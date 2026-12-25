import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  buildSanitizedQaEnv,
  validateChromiumPath,
  detectBrowserVersion,
  validateLocalQaBaseUrl,
  validateProductionSmokeUrl,
} from '../../qa-agent/lib/qaSecurity.mjs';
import {
  createDashboardServer,
  DASHBOARD_HOST,
  DASHBOARD_CSP,
  isValidLocalHostHeader,
} from '../../qa-agent/dashboard/server.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf-8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

test('F1.1 Safe Chromium executable detection & literal argument execution', () => {
  const tmpDir = makeTempDir('qa-browser-test-');
  try {
    // Normal binary path containing spaces
    const spacedDir = path.join(tmpDir, 'browser with spaces');
    fs.mkdirSync(spacedDir, { recursive: true });
    const fakeBin = path.join(spacedDir, 'chrome');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho "Chromium 155.0"\n', { mode: 0o755 });

    const validCheck = validateChromiumPath(fakeBin);
    assert.equal(validCheck.valid, true);
    assert.equal(validCheck.path, fakeBin);

    // Verify detectBrowserVersion passes bin + ['--version'] with shell:false and no shell interpolation
    let recordedCall = null;
    const version = detectBrowserVersion({
      env: { QA_CHROMIUM_PATH: fakeBin, PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret-value' },
      execFile: (file, args, opts) => {
        recordedCall = { file, args, opts };
        return 'Google Chrome for Testing 155.0.0.0\n';
      },
    });
    assert.equal(version, 'Google Chrome for Testing 155.0.0.0');
    assert.equal(recordedCall.file, fakeBin);
    assert.deepEqual(recordedCall.args, ['--version']);
    assert.equal(recordedCall.opts.shell, false);
    assert.equal(recordedCall.opts.env.OPENAI_API_KEY, undefined);

    // Missing browser path falls back safely
    const missing = detectBrowserVersion({
      env: { QA_CHROMIUM_PATH: path.join(tmpDir, 'missing-chrome') },
      fsOps: { existsSync: () => false },
    });
    assert.equal(missing, 'Playwright Chromium');

    // Directory path rejected as invalid executable
    assert.equal(validateChromiumPath(spacedDir).valid, false);

    // Malicious-looking values rejected safely and never executed
    const maliciousValues = [
      'chrome; rm -rf /',
      '/bin/sh -c "id"',
      '$(whoami)',
      '`touch /tmp/pwned`',
      '/tmp/chrome\n--malicious',
      '/tmp/chrome\0evil',
    ];
    for (const val of maliciousValues) {
      let called = false;
      const check = validateChromiumPath(val);
      assert.equal(check.valid, false, `Expected malicious path rejected: ${val}`);
      detectBrowserVersion({
        env: { QA_CHROMIUM_PATH: val },
        fsOps: { existsSync: () => false },
        execFile: () => {
          called = true;
          return 'should-not-run';
        },
      });
      assert.equal(called, false, `execFile must not execute for ${val}`);
    }

    // Even if a weird filename WITH spaces/semicolon literally exists on disk, shell:false passes it verbatim (no shell exec)
    const weirdExistingFile = path.join(spacedDir, 'chrome;echo pwn');
    fs.writeFileSync(weirdExistingFile, 'stub', { mode: 0o755 });
    let capturedWeirdBin = null;
    detectBrowserVersion({
      env: { QA_CHROMIUM_PATH: weirdExistingFile },
      execFile: (bin, args, opts) => {
        capturedWeirdBin = { bin, args, shell: opts.shell };
        throw new Error('simulated --version failure');
      },
    });
    assert.equal(capturedWeirdBin.bin, weirdExistingFile);
    assert.deepEqual(capturedWeirdBin.args, ['--version']);
    assert.equal(capturedWeirdBin.shell, false);

    // Version detection failure gracefully falls back
    const versionErrResult = detectBrowserVersion({
      env: { QA_CHROMIUM_PATH: fakeBin },
      execFile: () => {
        throw new Error('exit code 1');
      },
    });
    assert.equal(versionErrResult, 'Chromium (detected)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F1.3 Subprocess environment isolation strips secrets and preserves required variables', () => {
  const dirtyEnv = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/home/tester',
    QA_CHROMIUM_PATH: '/opt/chrome/chrome',
    QA_PREVIEW_PORT: '4173',
    CI: 'true',
    OPENAI_API_KEY: 'sk-live-openai-secret',
    GEMINI_API_KEY: 'AIzaSyFakeSecret12345678901234567890',
    QA_OPENROUTER_API_KEY: 'sk-or-v1-secret',
    FIREBASE_TOKEN: 'fb-secret-token',
    GITHUB_TOKEN: 'ghp_secret12345678901234567890',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    PERSONAL_SECRET: 'do-not-leak',
  };

  const clean = buildSanitizedQaEnv(dirtyEnv);
  assert.equal(clean.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(clean.HOME, '/home/tester');
  assert.equal(clean.QA_CHROMIUM_PATH, '/opt/chrome/chrome');
  assert.equal(clean.QA_PREVIEW_PORT, '4173');
  assert.equal(clean.CI, 'true');

  assert.equal('OPENAI_API_KEY' in clean, false);
  assert.equal('GEMINI_API_KEY' in clean, false);
  assert.equal('QA_OPENROUTER_API_KEY' in clean, false);
  assert.equal('FIREBASE_TOKEN' in clean, false);
  assert.equal('GITHUB_TOKEN' in clean, false);
  assert.equal('AWS_SECRET_ACCESS_KEY' in clean, false);
  assert.equal('PERSONAL_SECRET' in clean, false);

  // Missing optional env vars do not crash
  const minimal = buildSanitizedQaEnv({});
  assert.deepEqual(minimal, {});
});

test('F1.2 Origin separation: standard local QA allows loopback only; prod smoke requires explicit opt-in', () => {
  assert.equal(validateLocalQaBaseUrl(undefined, 4173), 'http://127.0.0.1:4173');
  assert.equal(validateLocalQaBaseUrl('http://localhost:4173', 4173), 'http://localhost:4173');

  // Misleading production origin & external hosts must be rejected in ordinary local QA
  assert.throws(() => validateLocalQaBaseUrl('https://novaka.pages.dev', 4173), /QA blocked/i);
  assert.throws(() => validateLocalQaBaseUrl('https://evil.example', 4173), /QA blocked/i);
  assert.throws(() => validateLocalQaBaseUrl('http://127.0.0.1.evil.com:4173', 4173), /QA blocked/i);

  // Production smoke mode requires explicit QA_PROD_SMOKE=readonly and allows ONLY https://novaka.pages.dev
  assert.throws(() => validateProductionSmokeUrl('https://novaka.pages.dev', undefined), /blocked/i);
  assert.throws(() => validateProductionSmokeUrl('https://evil.example', 'readonly'), /blocked/i);
  assert.equal(
    validateProductionSmokeUrl('https://novaka.pages.dev', 'readonly'),
    'https://novaka.pages.dev'
  );
});

test('F1.4 & F1.5 Local QA Dashboard CSP, localhost binding, host/origin checks, path traversal, and concurrency', async () => {
  const tmpDir = makeTempDir('qa-dash-test-');
  const reportsDir = path.join(tmpDir, 'qa-reports');
  const screenshotsDir = path.join(reportsDir, 'screenshots');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(screenshotsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(
    path.join(reportsDir, 'latest-report.json'),
    JSON.stringify({ appName: 'Novel Agent', totals: { total: 1, passed: 1, failed: 0 }, tests: [], screenshots: ['safe.png'] })
  );
  fs.writeFileSync(path.join(screenshotsDir, 'safe.png'), 'PNG_FAKE_BYTES');
  fs.writeFileSync(path.join(outsideDir, 'secret.png'), 'OUTSIDE_SECRET');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'SECRET_ENV_DATA');
  try {
    fs.symlinkSync(path.join(outsideDir, 'secret.png'), path.join(screenshotsDir, 'escape.png'));
  } catch {
    // Symlink creation may be restricted in some environments; non-traversal still runs
  }

  let activeMockChild = null;
  const server = createDashboardServer({
    reportsDir,
    screenshotsDir,
    spawnJob: () => {
      activeMockChild = new EventEmitter();
      return activeMockChild;
    },
  });

  await new Promise((resolve) => server.listen(0, DASHBOARD_HOST, resolve));
  const addr = server.address();
  const port = addr.port;

  try {
    // 1. Binds strictly to 127.0.0.1
    assert.equal(addr.address, '127.0.0.1');

    // 2. Strict CSP without unsafe-inline or unsafe-eval & external assets load cleanly
    const indexRes = await httpRequest({
      port,
      reqPath: '/',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers['content-security-policy'], DASHBOARD_CSP);
    assert.equal(indexRes.headers['content-security-policy'].includes("script-src 'self'"), true);
    assert.equal(indexRes.headers['content-security-policy'].includes('unsafe-inline'), false);
    assert.equal(indexRes.headers['content-security-policy'].includes('unsafe-eval'), false);
    assert.equal(indexRes.body.includes('<script src="/app.js"'), true);
    assert.equal(indexRes.body.includes('<link rel="stylesheet" href="/styles.css"'), true);
    // No inline <script> blocks left in HTML
    assert.equal(/<script(?![^>]*src=)/i.test(indexRes.body), false);

    const appJsRes = await httpRequest({
      port,
      reqPath: '/app.js',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(appJsRes.status, 200);
    assert.match(String(appJsRes.headers['content-type']), /javascript/i);

    const cssRes = await httpRequest({
      port,
      reqPath: '/styles.css',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(cssRes.status, 200);
    assert.match(String(cssRes.headers['content-type']), /css/i);

    // 3. Reject unexpected Host headers (plus empty/missing Host in validator)
    assert.equal(isValidLocalHostHeader(''), false);
    assert.equal(isValidLocalHostHeader(undefined), false);
    assert.equal(isValidLocalHostHeader('127.0.0.1:4180'), true);
    assert.equal(isValidLocalHostHeader('localhost:4180'), true);
    for (const badHost of ['evil.example', 'localhost.evil.com', '127.0.0.1.evil.com', '   ', '[::1]:4180']) {
      const badHostRes = await httpRequest({
        port,
        reqPath: '/api/report',
        headers: { Host: badHost },
      });
      assert.equal(badHostRes.status, 403, `Expected 403 for Host "${badHost}"`);
    }

    // 4. Reject unexpected Origin / Referer on POST routes
    for (const badOrigin of ['https://evil.example', 'http://localhost.evil.com', 'null']) {
      const badOriginRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/run',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: badOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'quick' }),
      });
      assert.equal(badOriginRes.status, 403, `Expected 403 for Origin "${badOrigin}"`);
    }

    const badRefRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/diagnose',
      headers: {
        Host: `127.0.0.1:${port}`,
        Referer: 'https://evil.example/attack.html',
      },
    });
    assert.equal(badRefRes.status, 403);

    // 5. Malformed request handling (invalid encoding, malformed JSON, oversized body)
    const badEncodingRes = await httpRequest({
      port,
      reqPath: '/api/screenshots/%E0%A4%A.png',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(badEncodingRes.status, 400);

    const badJsonRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/run',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
      },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);

    const largeBodyRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/run',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'quick', pad: 'x'.repeat(3000) }),
    });
    assert.equal(largeBodyRes.status, 413);

    // 6. Invalid HTTP methods rejected cleanly with 405
    const badMethodRoot = await httpRequest({
      port,
      method: 'DELETE',
      reqPath: '/',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(badMethodRoot.status, 405);

    const badMethodRun = await httpRequest({
      port,
      method: 'GET',
      reqPath: '/api/run',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(badMethodRun.status, 405);

    const badMethodReport = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/report',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(badMethodReport.status, 405);

    // 7. Path traversal & arbitrary file access blocked
    const traversalPaths = [
      '/api/screenshots/..%2F..%2Fpackage.json',
      '/api/screenshots/..%2Foutside%2Fsecret.png',
      '/api/screenshots/subdir%2Fsafe.png',
      '/api/screenshots/secret.txt',
      '/..%2Fpackage.json',
    ];
    for (const tp of traversalPaths) {
      const res = await httpRequest({
        port,
        reqPath: tp,
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.ok(res.status === 400 || res.status === 404, `Traversal path ${tp} gave ${res.status}`);
      assert.equal(res.body.includes('OUTSIDE_SECRET'), false);
      assert.equal(res.body.includes('SECRET_ENV_DATA'), false);
    }

    // Symlink escape inside screenshots dir must return 404 and never leak outside file
    if (fs.existsSync(path.join(screenshotsDir, 'escape.png'))) {
      const symlinkRes = await httpRequest({
        port,
        reqPath: '/api/screenshots/escape.png',
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(symlinkRes.status, 404);
      assert.equal(symlinkRes.body.includes('OUTSIDE_SECRET'), false);
    }

    // Valid screenshot succeeds
    const okShotRes = await httpRequest({
      port,
      reqPath: '/api/screenshots/safe.png',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(okShotRes.status, 200);
    assert.equal(okShotRes.body, 'PNG_FAKE_BYTES');

    // 8. Invalid QA mode names rejected
    for (const badPayload of [{ mode: 'destroy' }, { mode: 'quick;id' }, { mode: 123 }, ['quick']]) {
      const badModeRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/run',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(badPayload),
      });
      assert.equal(badModeRes.status, 400);
    }

    // 9. Duplicate / concurrent QA job handling returns 409 Conflict until active job closes
    const startRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/run',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'quick' }),
    });
    assert.equal(startRes.status, 202);

    const dupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/diagnose',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
      },
    });
    assert.equal(dupRes.status, 409);

    // Release mock job and confirm next request can proceed
    activeMockChild.emit('close', 0);
    const diagRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/diagnose',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
      },
    });
    assert.equal(diagRes.status, 202);
    activeMockChild.emit('close', 0);

    // 10. Error messages do not expose env vars or filesystem paths
    assert.equal(badJsonRes.body.includes(tmpDir), false);
    assert.equal(badJsonRes.body.includes('process.env'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
