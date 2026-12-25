import { CompanionConfig, CompanionLimits } from './types.ts';

export const HARD_LIMIT_CEILINGS: CompanionLimits = {
  maxActiveSessions: 2,
  maxConcurrentTasks: 2,
  navigationTimeoutMs: 30_000,
  actionTimeoutMs: 15_000,
  sessionIdleTimeoutMs: 15 * 60_000,
  sessionTtlMs: 60 * 60_000,
  maxScreenshotBytes: 5 * 1024 * 1024,
  maxExtractedTextBytes: 100 * 1024,
  maxDownloadBytes: 25 * 1024 * 1024,
  maxRequestBodyBytes: 256 * 1024,
  pairingChallengeTtlMs: 2 * 60_000,
  timestampSkewMs: 30_000,
  maxNonces: 2_000,
  maxEvidencePerSession: 100,
};

export const DEFAULT_COMPANION_PORT = 47_821;
export const DEFAULT_COMPANION_HOST = '127.0.0.1';

export const DEFAULT_ALLOWED_PWA_ORIGINS = [
  'http://127.0.0.1:3000',
  'http://localhost:3000',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'https://novaka.pages.dev',
];

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(Math.floor(val), max));
}

export function buildCompanionConfig(overrides: Partial<Omit<CompanionConfig, 'limits'>> & { limits?: Partial<CompanionLimits> } = {}): CompanionConfig {
  const host = (overrides.host ?? DEFAULT_COMPANION_HOST).trim();
  const limitsOverrides = overrides.limits ?? {};
  const limits: CompanionLimits = {
    maxActiveSessions: clampInt(limitsOverrides.maxActiveSessions, HARD_LIMIT_CEILINGS.maxActiveSessions, 1, HARD_LIMIT_CEILINGS.maxActiveSessions),
    maxConcurrentTasks: clampInt(limitsOverrides.maxConcurrentTasks, HARD_LIMIT_CEILINGS.maxConcurrentTasks, 1, HARD_LIMIT_CEILINGS.maxConcurrentTasks),
    navigationTimeoutMs: clampInt(limitsOverrides.navigationTimeoutMs, HARD_LIMIT_CEILINGS.navigationTimeoutMs, 1_000, HARD_LIMIT_CEILINGS.navigationTimeoutMs),
    actionTimeoutMs: clampInt(limitsOverrides.actionTimeoutMs, HARD_LIMIT_CEILINGS.actionTimeoutMs, 500, HARD_LIMIT_CEILINGS.actionTimeoutMs),
    sessionIdleTimeoutMs: clampInt(limitsOverrides.sessionIdleTimeoutMs, HARD_LIMIT_CEILINGS.sessionIdleTimeoutMs, 5_000, HARD_LIMIT_CEILINGS.sessionIdleTimeoutMs),
    sessionTtlMs: clampInt(limitsOverrides.sessionTtlMs, HARD_LIMIT_CEILINGS.sessionTtlMs, 30_000, HARD_LIMIT_CEILINGS.sessionTtlMs),
    maxScreenshotBytes: clampInt(limitsOverrides.maxScreenshotBytes, HARD_LIMIT_CEILINGS.maxScreenshotBytes, 10_240, HARD_LIMIT_CEILINGS.maxScreenshotBytes),
    maxExtractedTextBytes: clampInt(limitsOverrides.maxExtractedTextBytes, HARD_LIMIT_CEILINGS.maxExtractedTextBytes, 1_024, HARD_LIMIT_CEILINGS.maxExtractedTextBytes),
    maxDownloadBytes: clampInt(limitsOverrides.maxDownloadBytes, HARD_LIMIT_CEILINGS.maxDownloadBytes, 1_024, HARD_LIMIT_CEILINGS.maxDownloadBytes),
    maxRequestBodyBytes: clampInt(limitsOverrides.maxRequestBodyBytes, HARD_LIMIT_CEILINGS.maxRequestBodyBytes, 4_096, HARD_LIMIT_CEILINGS.maxRequestBodyBytes),
    pairingChallengeTtlMs: clampInt(limitsOverrides.pairingChallengeTtlMs, HARD_LIMIT_CEILINGS.pairingChallengeTtlMs, 10_000, HARD_LIMIT_CEILINGS.pairingChallengeTtlMs),
    timestampSkewMs: clampInt(limitsOverrides.timestampSkewMs, HARD_LIMIT_CEILINGS.timestampSkewMs, 5_000, HARD_LIMIT_CEILINGS.timestampSkewMs),
    maxNonces: clampInt(limitsOverrides.maxNonces, HARD_LIMIT_CEILINGS.maxNonces, 50, HARD_LIMIT_CEILINGS.maxNonces),
    maxEvidencePerSession: clampInt(limitsOverrides.maxEvidencePerSession, HARD_LIMIT_CEILINGS.maxEvidencePerSession, 10, HARD_LIMIT_CEILINGS.maxEvidencePerSession),
  };

  return {
    host,
    port: clampInt(overrides.port, DEFAULT_COMPANION_PORT, 0, 65_535),
    allowedPwaOrigins: (overrides.allowedPwaOrigins ?? DEFAULT_ALLOWED_PWA_ORIGINS).map((o) => o.trim().replace(/\/+$/, '')),
    headless: overrides.headless ?? true,
    allowLocalhostForDev: overrides.allowLocalhostForDev ?? false,
    downloadRootDir: overrides.downloadRootDir,
    limits,
  };
}
