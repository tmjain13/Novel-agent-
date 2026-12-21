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

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(THIS_DIR, '..', '..');
const REPORTS_DIR = path.join(ROOT, 'qa-reports');
const SCREENSHOTS_DIR = path.join(REPORTS_DIR, 'screenshots');
const DASHBOARD_HTML = path.join(THIS_DIR, 'index.html');
const HOST = '127.0.0.1';
const PORT = Number(process.env.QA_UI_PORT || 4180);

const ALLOWED_RUN_MODES = new Set(['quick', 'full', 'mobile']);
let activeJob = null;

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function isValidLocalHost(req) {
  const host = String(req.headers.host || '').split(':')[0];
  return host === '127.0.0.1' || host === 'localhost';
}

function isValidOriginForPost(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function startAllowlistedJob(name, script, args) {
  if (activeJob) {
    return { started: false, error: `A QA job (${activeJob.name}) is already running.` };
  }
  activeJob = { name, startedAt: new Date().toISOString() };
  const child = spawn('node', [script, ...args], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  child.on('close', () => {
    activeJob = null;
  });
  child.on('error', () => {
    activeJob = null;
  });
  return { started: true, job: activeJob };
}

const server = http.createServer((req, res) => {
  if (!isValidLocalHost(req)) {
    sendJson(res, 403, { error: 'Dashboard is strictly restricted to localhost / 127.0.0.1.' });
    return;
  }

  const parsed = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = parsed.pathname;

  if (req.method === 'GET' && pathname === '/') {
    const html = fs.readFileSync(DASHBOARD_HTML, 'utf-8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/report') {
    sendJson(res, 200, {
      runningJob: activeJob,
      report: readJsonFile(path.join(REPORTS_DIR, 'latest-report.json')),
      diagnosis: readJsonFile(path.join(REPORTS_DIR, 'latest-diagnosis.json')),
    });
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/screenshots/')) {
    const rawName = decodeURIComponent(pathname.slice('/api/screenshots/'.length));
    const safeName = path.basename(rawName);
    if (!/\.(png|jpg|jpeg|webp)$/i.test(safeName)) {
      sendJson(res, 400, { error: 'Invalid image filename.' });
      return;
    }
    const target = path.resolve(SCREENSHOTS_DIR, safeName);
    if (!target.startsWith(SCREENSHOTS_DIR + path.sep) || !fs.existsSync(target)) {
      sendJson(res, 404, { error: 'Screenshot not found.' });
      return;
    }
    const mime = safeName.endsWith('.png') ? 'image/png' : 'image/jpeg';
    res.writeHead(200, {
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(target).pipe(res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/run') {
    if (!isValidOriginForPost(req)) {
      sendJson(res, 403, { error: 'Blocked cross-origin request.' });
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 2048) req.destroy();
    });
    req.on('end', () => {
      let mode = 'quick';
      try {
        mode = JSON.parse(body || '{}').mode || 'quick';
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body.' });
        return;
      }
      if (!ALLOWED_RUN_MODES.has(mode)) {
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

  if (req.method === 'POST' && pathname === '/api/diagnose') {
    if (!isValidOriginForPost(req)) {
      sendJson(res, 403, { error: 'Blocked cross-origin request.' });
      return;
    }
    const result = startAllowlistedJob('diagnose', path.join('qa-agent', 'diagnose.mjs'), []);
    sendJson(res, result.started ? 202 : 409, result);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`Novel Agent Local QA Dashboard running at http://${HOST}:${PORT}`);
  console.log('Restricted strictly to localhost. Press Ctrl+C to stop.');
});
