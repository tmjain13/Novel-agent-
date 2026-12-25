/**
 * Shared security utilities for Novel Agent QA tooling.
 * Keeps browser binary validation, subprocess env isolation, and QA origin checks in one place.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DEFAULT_PREINSTALLED_CHROMIUM =
  '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';

export const PRODUCTION_ORIGIN = 'https://novaka.pages.dev';

/**
 * Strict allowlist of environment variables inherited by QA child processes.
 * Excludes API keys, Firebase/Google/GitHub/Cloudflare tokens, and personal secrets.
 */
export const SAFE_QA_ENV_ALLOWLIST = new Set([
  // Cross-platform OS runtime basics
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'COLORTERM',
  'FORCE_COLOR',
  'NO_COLOR',
  'CI',
  // Linux display / library resolution for headless Chromium
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'LD_LIBRARY_PATH',
  // Node / npm / Playwright runtime configuration (non-secret)
  'NODE_ENV',
  'PLAYWRIGHT_BROWSERS_PATH',
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
  'QA_CHROMIUM_PATH',
  'QA_PREVIEW_PORT',
  'QA_BASE_URL',
  'QA_UI_PORT',
  'QA_PROD_SMOKE',
]);

export function buildSanitizedQaEnv(sourceEnv = process.env, extraEnv = {}) {
  const clean = {};
  if (sourceEnv && typeof sourceEnv === 'object') {
    for (const key of Object.keys(sourceEnv)) {
      if (SAFE_QA_ENV_ALLOWLIST.has(key) && typeof sourceEnv[key] === 'string') {
        clean[key] = sourceEnv[key];
      }
    }
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (SAFE_QA_ENV_ALLOWLIST.has(key) && typeof val === 'string') {
        clean[key] = val;
      }
    }
  }
  return clean;
}

/**
 * Validates that a candidate Chromium binary path is a clean, absolute, regular executable file.
 * Prevents shell metacharacter / control-character injection and rejects directories or non-files.
 */
export function validateChromiumPath(
  candidatePath,
  {
    platform = process.platform,
    existsSync = fs.existsSync,
    statSync = fs.statSync,
    accessSync = fs.accessSync,
  } = {}
) {
  if (typeof candidatePath !== 'string') {
    return { valid: false, reason: 'empty_or_non_string' };
  }
  const trimmed = candidatePath.trim();
  if (!trimmed) {
    return { valid: false, reason: 'empty' };
  }
  // Reject NUL bytes and ASCII control characters (newlines, tabs, etc.)
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { valid: false, reason: 'control_characters' };
  }
  // Require an explicit filesystem path rather than bare commands or inline shell snippets
  if (!path.isAbsolute(trimmed)) {
    return { valid: false, reason: 'must_be_absolute_path' };
  }

  const resolved = path.resolve(trimmed);
  try {
    if (!existsSync(resolved)) {
      return { valid: false, reason: 'not_found' };
    }
    const stat = statSync(resolved);
    if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) {
      return { valid: false, reason: 'not_regular_file' };
    }
    if (platform !== 'win32') {
      accessSync(resolved, fs.constants.X_OK);
    }
    return { valid: true, path: resolved };
  } catch {
    return { valid: false, reason: 'not_executable_or_inaccessible' };
  }
}

export function detectChromiumExecutable({
  env = process.env,
  fsOps = {},
} = {}) {
  const candidates = [env?.QA_CHROMIUM_PATH, DEFAULT_PREINSTALLED_CHROMIUM].filter(
    (v) => typeof v === 'string' && v.trim().length > 0
  );
  for (const candidate of candidates) {
    const check = validateChromiumPath(candidate, fsOps);
    if (check.valid) {
      return check.path;
    }
  }
  return undefined;
}

export function detectBrowserVersion({
  env = process.env,
  fsOps = {},
  execFile = execFileSync,
} = {}) {
  const bin = detectChromiumExecutable({ env, fsOps });
  if (!bin) {
    return 'Playwright Chromium';
  }
  try {
    const output = execFile(bin, ['--version'], {
      encoding: 'utf-8',
      shell: false,
      timeout: 5000,
      windowsHide: true,
      env: buildSanitizedQaEnv(env),
    });
    const trimmed = String(output || '').trim();
    return trimmed || 'Chromium (detected)';
  } catch {
    return 'Chromium (detected)';
  }
}

/**
 * Local QA origin validator: strictly permits loopback HTTP origins only.
 * Production origins are never allowed in normal mutating/synthetic QA runs.
 */
export function validateLocalQaBaseUrl(rawUrl, previewPort = 4173) {
  const baseUrl = rawUrl || `http://127.0.0.1:${previewPort}`;
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`QA blocked: invalid QA_BASE_URL (${baseUrl}).`);
  }

  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');

  if (!isLoopbackHttp) {
    throw new Error(
      `QA blocked: ordinary QA only targets local loopback previews (http://127.0.0.1 or http://localhost). Received: ${baseUrl}. Use the explicit read-only smoke mode (npm run qa:smoke:prod) for production checks.`
    );
  }
  return parsed.toString().replace(/\/$/, '');
}

/**
 * Read-only production smoke validator: requires explicit opt-in and permits ONLY https://novaka.pages.dev.
 */
export function validateProductionSmokeUrl(rawUrl, smokeFlag) {
  if (smokeFlag !== 'readonly') {
    throw new Error(
      'Production smoke mode blocked: set QA_PROD_SMOKE=readonly explicitly (or run npm run qa:smoke:prod). No destructive tests are permitted against production.'
    );
  }
  const target = rawUrl || PRODUCTION_ORIGIN;
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error(`Production smoke blocked: invalid URL (${target}).`);
  }
  if (parsed.origin !== PRODUCTION_ORIGIN) {
    throw new Error(
      `Production smoke blocked: only ${PRODUCTION_ORIGIN} is permitted. Received: ${target}.`
    );
  }
  return PRODUCTION_ORIGIN;
}
