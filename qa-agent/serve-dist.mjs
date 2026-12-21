#!/usr/bin/env node
/**
 * Serves the built ./dist directory on 127.0.0.1 with the EXACT security headers
 * parsed from public/_headers so Playwright catches real CSP / header issues.
 * Dev/QA only — never included in dist/ or the production PWA bundle.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const HEADERS_FILE = path.join(ROOT, 'public', '_headers');
const HOST = '127.0.0.1';
const PORT = Number(process.env.QA_PREVIEW_PORT || 4173);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
};

function parseHeadersFile(filePath) {
  const rules = [];
  if (!fs.existsSync(filePath)) return rules;
  let current = null;
  for (const rawLine of fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(rawLine)) {
      current = { pattern: trimmed, headers: {} };
      rules.push(current);
    } else if (current) {
      const idx = trimmed.indexOf(':');
      if (idx > 0) {
        const key = trimmed.slice(0, idx).trim();
        const value = trimmed.slice(idx + 1).trim();
        current.headers[key] = value;
      }
    }
  }
  return rules;
}

function matchHeaders(rules, urlPath) {
  const merged = {};
  for (const rule of rules) {
    if (rule.pattern === '/*' || rule.pattern === urlPath) {
      Object.assign(merged, rule.headers);
    }
  }
  return merged;
}

const headerRules = parseHeadersFile(HEADERS_FILE);

const server = http.createServer((req, res) => {
  if (!req.url || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let parsedPath = '/';
  try {
    parsedPath = decodeURIComponent(new URL(req.url, `http://${HOST}:${PORT}`).pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  // Confine file resolution strictly inside DIST_DIR
  const safeRelative = parsedPath === '/' ? 'index.html' : parsedPath.replace(/^\/+/, '');
  let targetPath = path.resolve(DIST_DIR, safeRelative);
  if (!targetPath.startsWith(DIST_DIR + path.sep) && targetPath !== DIST_DIR) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
    // SPA fallback for client routes (never for asset extensions)
    if (path.extname(safeRelative)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    targetPath = path.join(DIST_DIR, 'index.html');
  }

  if (!fs.existsSync(targetPath)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('dist/index.html missing — run npm run build first.');
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    ...matchHeaders(headerRules, parsedPath),
  };

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(targetPath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`Novel Agent QA preview server listening at http://${HOST}:${PORT} (CSP from public/_headers)`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
