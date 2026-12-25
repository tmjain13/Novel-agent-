#!/usr/bin/env node
/**
 * Novel Agent — Local-Only QA Dashboard Server (127.0.0.1 ONLY)
 *
 * Never included in dist/ or the production PWA bundle.
 * Allows running Quick / Full / Mobile tests and viewing redacted reports & screenshots locally.
 * Strictly read-only on application source code.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSanitizedQaEnv } from '../lib/qaSecurity.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(THIS_DIR, '..', '..');
export const DASHBOARD_HOST = '127.0.0.1';
export const DEFAULT_DASHBOARD_PORT = Number(process.env.QA_UI_PORT || 4180);

export const DASHBOARD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export const ALLOWED_RUN_MODES = new Set(['quick', 'full', 'mobile']);
const SAFE_SCREENSHOT_NAME_RE = /^[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/i;
const SAFE_REPORT_NAMES = new Set(['latest-report.json', 'latest-diagnosis.json']);
const VALID_LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;
const MAX_JSON_BODY_BYTES = 2048;

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendMethodNotAllowed(res, allowedMethods) {
  sendJson(
    res,
    405,
    { error: `Method not allowed. Allowed: ${allowedMethods.join(', ')}.` },
    { Allow: allowedMethods.join(', ') }
  );
}

export function isValidLocalHostHeader(hostHeader) {
  const host = String(hostHeader || '').trim();
  return VALID_LOCAL_HOST_RE.test(host);
}

export function isValidLocalOriginOrReferer(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    try {
      const parsed = new URL(String(origin));
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      );
    } catch {
      return false;
    }
  }
  const referer = req.headers.referer;
  if (referer !== undefined) {
    try {
      const parsed = new URL(String(referer));
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      );
    } catch {
      return false;
    }
  }
  return true;
}

function resolveRealConfinedPath(baseDir, candidateName) {
  const resolvedBase = path.resolve(baseDir);
  if (!fs.existsSync(resolvedBase)) return null;
  const realBase = fs.realpathSync(resolvedBase);
  const candidate = path.resolve(realBase, candidateName);
  if (!candidate.startsWith(realBase + path.sep)) return null;
  if (!fs.existsSync(candidate)) return null;
  const realCandidate = fs.realpathSync(candidate);
  if (!realCandidate.startsWith(realBase + path.sep)) return null;
  const stat = fs.statSync(realCandidate);
  if (!stat.isFile()) return null;
  return realCandidate;
}

function readConfinedReportJson(reportsDir, filename) {
  if (!SAFE_REPORT_NAMES.has(filename)) return null;
  const safePath = resolveRealConfinedPath(reportsDir, filename);
  if (!safePath) return null;
  try {
    return JSON.parse(fs.readFileSync(safePath, 'utf-8'));
  } catch {
    return null;
  }
}

export function createDashboardServer({
  rootDir = DEFAULT_ROOT,
  reportsDir = path.join(DEFAULT_ROOT, 'qa-reports'),
  screenshotsDir = path.join(DEFAULT_ROOT, 'qa-reports', 'screenshots'),
  dashboardDir = THIS_DIR,
  spawnJob,
} = {}) {
  let activeJob = null;

  const defaultSpawnJob = (scriptRelPath, args) =>
    spawn(process.execPath, [path.join(rootDir, scriptRelPath), ...args], {
      cwd: rootDir,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
      env: buildSanitizedQaEnv(process.env),
    });

  const jobRunner = spawnJob || defaultSpawnJob;

  function startAllowlistedJob(name, scriptRelPath, args) {
    if (activeJob) {
      return { started: false, error: `A QA job (${activeJob.name}) is already running.` };
    }
    const job = { name, startedAt: new Date().toISOString() };
    activeJob = job;

    let child;
    try {
      child = jobRunner(scriptRelPath, args);
    } catch {
      activeJob = null;
      return { started: false, error: 'Failed to launch QA job safely.' };
    }

    const release = () => {
      if (activeJob === job) {
        activeJob = null;
      }
    };

    if (child && typeof child.on === 'function') {
      child.on('close', release);
      child.on('exit', release);
      child.on('error', release);
    } else {
      release();
    }

    return { started: true, job };
  }

  return http.createServer((req, res) => {
    try {
      if (!isValidLocalHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: 'Dashboard is strictly restricted to localhost / 127.0.0.1.' });
        return;
      }

      const method = String(req.method || 'GET').toUpperCase();
      let parsedUrl;
      try {
        parsedUrl = new URL(req.url || '/', `http://${DASHBOARD_HOST}:${DEFAULT_DASHBOARD_PORT}`);
      } catch {
        sendJson(res, 400, { error: 'Malformed request URL.' });
        return;
      }
      const pathname = parsedUrl.pathname;

      if (pathname === '/') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(res, ['GET', 'HEAD']);
          return;
        }
        const html = fs.readFileSync(path.join(dashboardDir, 'index.html'), 'utf-8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': DASHBOARD_CSP,
        });
        res.end(method === 'HEAD' ? undefined : html);
        return;
      }

      if (pathname === '/app.js' || pathname === '/styles.css') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(res, ['GET', 'HEAD']);
          return;
        }
        const assetFile = pathname === '/app.js' ? 'app.js' : 'styles.css';
        const contentType =
          pathname === '/app.js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8';
        const body = fs.readFileSync(path.join(dashboardDir, assetFile), 'utf-8');
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : body);
        return;
      }

      if (pathname === '/api/report') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(res, ['GET', 'HEAD']);
          return;
        }
        const payload = {
          runningJob: activeJob,
          report: readConfinedReportJson(reportsDir, 'latest-report.json'),
          diagnosis: readConfinedReportJson(reportsDir, 'latest-diagnosis.json'),
        };
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendJson(res, 200, payload);
        return;
      }

      if (pathname.startsWith('/api/screenshots/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(res, ['GET', 'HEAD']);
          return;
        }
        let rawName;
        try {
          rawName = decodeURIComponent(pathname.slice('/api/screenshots/'.length));
        } catch {
          sendJson(res, 400, { error: 'Malformed screenshot filename.' });
          return;
        }
        if (
          !rawName ||
          rawName.includes('/') ||
          rawName.includes('\\') ||
          rawName.includes('..') ||
          !SAFE_SCREENSHOT_NAME_RE.test(rawName)
        ) {
          sendJson(res, 400, { error: 'Invalid screenshot filename.' });
          return;
        }
        const target = resolveRealConfinedPath(screenshotsDir, rawName);
        if (!target) {
          sendJson(res, 404, { error: 'Screenshot not found.' });
          return;
        }
        const ext = path.extname(target).toLowerCase();
        const mime =
          ext === '.png'
            ? 'image/png'
            : ext === '.webp'
            ? 'image/webp'
            : 'image/jpeg';
        res.writeHead(200, {
          'Content-Type': mime,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        if (method === 'HEAD') {
          res.end();
          return;
        }
        fs.createReadStream(target).pipe(res);
        return;
      }

      if (pathname === '/api/run') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, ['POST']);
          return;
        }
        if (!isValidLocalOriginOrReferer(req)) {
          sendJson(res, 403, { error: 'Blocked cross-origin request.' });
          return;
        }
        let body = '';
        let tooLarge = false;
        req.on('data', (chunk) => {
          body += chunk;
          if (Buffer.byteLength(body, 'utf-8') > MAX_JSON_BODY_BYTES) {
            tooLarge = true;
          }
        });
        req.on('end', () => {
          if (tooLarge) {
            sendJson(res, 413, { error: 'Request body too large.' });
            return;
          }
          let parsedBody;
          try {
            parsedBody = body.trim() ? JSON.parse(body) : {};
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body.' });
            return;
          }
          if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
            sendJson(res, 400, { error: 'Request body must be a JSON object.' });
            return;
          }
          const mode = parsedBody.mode === undefined ? 'quick' : parsedBody.mode;
          if (typeof mode !== 'string' || !ALLOWED_RUN_MODES.has(mode)) {
            sendJson(res, 400, { error: 'Allowed modes: quick, full, mobile.' });
            return;
          }
          const result = startAllowlistedJob(`run-${mode}`, path.join('qa-agent', 'run-qa.mjs'), [
            `--mode=${mode}`,
          ]);
          sendJson(res, result.started ? 202 : 409, result);
        });
        return;
      }

      if (pathname === '/api/diagnose') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, ['POST']);
          return;
        }
        if (!isValidLocalOriginOrReferer(req)) {
          sendJson(res, 403, { error: 'Blocked cross-origin request.' });
          return;
        }
        const result = startAllowlistedJob('diagnose', path.join('qa-agent', 'diagnose.mjs'), []);
        sendJson(res, result.started ? 202 : 409, result);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal dashboard server error.' });
      }
    }
  });
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const server = createDashboardServer();
  server.listen(DEFAULT_DASHBOARD_PORT, DASHBOARD_HOST, () => {
    console.log(
      `Novel Agent Local QA Dashboard running at http://${DASHBOARD_HOST}:${DEFAULT_DASHBOARD_PORT}`
    );
    console.log('Restricted strictly to localhost. Press Ctrl+C to stop.');
  });
}
