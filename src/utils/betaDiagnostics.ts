import { StorageService } from '../db/storage';
import {
  PROVIDER_CATALOG,
  getProviderConnectionStatus,
  scrubApiKey,
} from '../services/ai/providerRegistry';
import { UsageTracker } from '../services/ai/usageTracker';
import { AIProviderId, ProviderConnectionStatus } from '../types';
import { BrowserCapabilities, detectBrowserCapabilities } from './browserCapabilities';

export const APP_BETA_VERSION = '1.0.0-beta.1';

export interface ProviderDiagnosticSummary {
  providerId: AIProviderId;
  name: string;
  status: ProviderConnectionStatus;
  configuredModel: string;
  sessionKeyPresent: boolean;
}

export interface BetaDiagnosticReport {
  appName: string;
  appVersion: string;
  generatedAt: string;
  storage: {
    databaseName: string;
    schemaVersion: number;
    initialized: boolean;
    status: 'healthy' | 'warning';
    error: string | null;
    projectCount: number;
    totalChapters: number;
    lastBackupAt: string | null;
    persistence: 'granted' | 'best-effort' | 'unsupported';
    quotaEstimate?: {
      usageBytes: number;
      quotaBytes: number;
    };
  };
  serviceWorker: {
    supported: boolean;
    status: 'active' | 'registered' | 'not-registered' | 'unsupported';
  };
  network: {
    online: boolean;
  };
  providers: ProviderDiagnosticSummary[];
  usage: {
    localRecordCount: number;
  };
  capabilities: BrowserCapabilities;
  compatibilityWarnings: string[];
  notes: string;
}

export function detectBrowserCompatibilityWarnings(): string[] {
  const warnings: string[] = [];

  if (typeof indexedDB === 'undefined') {
    warnings.push('IndexedDB is unavailable in this browser. Projects cannot persist across reloads.');
  }

  try {
    if (typeof localStorage === 'undefined') {
      warnings.push('localStorage is unavailable; theme preferences may reset on reload.');
    }
  } catch {
    warnings.push('Browser storage access is restricted by privacy settings.');
  }

  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    warnings.push('Service Worker offline caching is unsupported in this browser.');
  } else if (
    typeof window !== 'undefined' &&
    window.location.protocol !== 'https:' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1'
  ) {
    warnings.push('Service Workers require HTTPS (or localhost) to cache the app for offline use.');
  }

  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    warnings.push('File download APIs (Blob / createObjectURL) are unavailable for exports.');
  }

  return warnings;
}

export async function collectBetaDiagnosticReport(): Promise<BetaDiagnosticReport> {
  const novels = StorageService.getNovels();
  const totalChapters = novels.reduce(
    (sum, n) => sum + StorageService.getChapters(n.id).length,
    0
  );
  const storageError = StorageService.getLastStorageError();
  const lastBackupTs = StorageService.getLastBackupDate();
  const aiState = StorageService.getGlobalAIState();
  const connected = new Set(StorageService.getConnectedProviders());

  const persistence = await StorageService.getStoragePersistenceStatus();

  let quotaEstimate: BetaDiagnosticReport['storage']['quotaEstimate'];
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.usage === 'number' && typeof est.quota === 'number') {
        quotaEstimate = { usageBytes: est.usage, quotaBytes: est.quota };
      }
    } catch {
      // ignore unsupported storage.estimate()
    }
  }

  let swStatus: BetaDiagnosticReport['serviceWorker']['status'] = 'unsupported';
  const swSupported = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  if (swSupported) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg?.active) {
        swStatus = 'active';
      } else if (reg) {
        swStatus = 'registered';
      } else {
        swStatus = 'not-registered';
      }
    } catch {
      swStatus = 'not-registered';
    }
  }

  const providers: ProviderDiagnosticSummary[] = (Object.keys(PROVIDER_CATALOG) as AIProviderId[]).map(
    (id) => {
      const meta = PROVIDER_CATALOG[id];
      const cfg = aiState.providers[id];
      const hasKey = connected.has(id);
      return {
        providerId: id,
        name: meta.name,
        status: getProviderConnectionStatus(id, cfg, hasKey),
        configuredModel: cfg?.defaultModel || meta.defaultModel || 'Not set',
        sessionKeyPresent: hasKey,
      };
    }
  );

  const warnings = detectBrowserCompatibilityWarnings();
  if (quotaEstimate && quotaEstimate.quotaBytes > 0 && quotaEstimate.usageBytes / quotaEstimate.quotaBytes > 0.85) {
    warnings.push('Browser storage is above 85% capacity. Export a full backup and consider freeing space.');
  }
  if (storageError) {
    warnings.push(`Storage notice: ${storageError}`);
  }

  return {
    appName: 'AI Novel Studio',
    appVersion: APP_BETA_VERSION,
    generatedAt: new Date().toISOString(),
    storage: {
      databaseName: 'ai_novel_studio_db',
      schemaVersion: 3,
      initialized: StorageService.isStorageInitialized(),
      status: storageError ? 'warning' : 'healthy',
      error: storageError,
      projectCount: novels.length,
      totalChapters,
      lastBackupAt: lastBackupTs ? new Date(lastBackupTs).toISOString() : null,
      persistence,
      ...(quotaEstimate ? { quotaEstimate } : {}),
    },
    serviceWorker: {
      supported: swSupported,
      status: swStatus,
    },
    network: {
      online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
    },
    providers,
    usage: {
      localRecordCount: UsageTracker.getRecords().length,
    },
    capabilities: detectBrowserCapabilities(),
    compatibilityWarnings: warnings,
    notes:
      'Sanitized local-only Beta Diagnostic Report. API keys, manuscript prose, and personal content are strictly excluded.',
  };
}

export function serializeSanitizedDiagnosticReport(
  report: BetaDiagnosticReport,
  activeSessionKeys: string[] = []
): string {
  let json = JSON.stringify(
    report,
    (key, value) => (key.toLowerCase().includes('apikey') ? undefined : value),
    2
  );
  for (const k of activeSessionKeys) {
    json = scrubApiKey(json, k);
  }
  return scrubApiKey(json);
}
