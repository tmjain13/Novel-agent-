import {
  AI_HOST_COMPATIBILITY_REGISTRY,
  evaluateAiHostLifecycle,
} from '../mcp/aiHostRegistry';
import { defaultConnectorRegistry } from '../agent/connectorRegistry';
import { ConnectorAuthStatus } from '../agent/connectorTypes';
import {
  CompanionHealthStatus,
  defaultBrowserCompanionClient,
} from '../connectors/browser/browserCompanionClient';
import {
  CLOUDFLARE_CONNECTOR_ID,
  hasCloudflareSessionToken,
} from '../connectors/cloudflare/cloudflareConnector';
import { listSelectedLocalFiles } from '../connectors/files/fileConnector';
import {
  GITHUB_CONNECTOR_ID,
  hasGitHubSessionToken,
} from '../connectors/github/githubConnector';

/** Exact truthful state taxonomy required by Milestone 6 Diagnostics. */
export type DiagnosticState =
  | 'Not Configured'
  | 'Configured'
  | 'Authenticated'
  | 'Connected'
  | 'Tested'
  | 'Unsupported'
  | 'Blocked'
  | 'Unknown';

export type FailureRecoveryCode =
  | 'companion_offline'
  | 'pairing_expired'
  | 'browser_unavailable'
  | 'oauth_failed'
  | 'invalid_config'
  | 'execution_interrupted'
  | 'credentials_expired'
  | 'permission_missing';

export interface FailureRecoveryGuide {
  code: FailureRecoveryCode;
  title: string;
  summary: string;
  steps: string[];
  autoRetryAllowed: boolean;
}

export interface DiagnosticCheckItem {
  id: string;
  label: string;
  state: DiagnosticState;
  explanation: string;
  recoveryCode?: FailureRecoveryCode;
  requiresDesktop?: boolean;
}

export interface UnifiedDiagnosticsReport {
  checkedAt: number;
  items: DiagnosticCheckItem[];
  readyCount: number;
  setupNeededCount: number;
  unsupportedCount: number;
}

export type AcceptanceStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT TESTED';

export interface AcceptanceTestResult {
  id: string;
  name: string;
  status: AcceptanceStatus;
  durationMs: number;
  evidence: string;
  note: string;
}

export const FAILURE_RECOVERY_GUIDES: readonly FailureRecoveryGuide[] = [
  {
    code: 'companion_offline',
    title: 'Lost Local Companion Connection',
    summary: 'The browser PWA cannot reach the optional companion on 127.0.0.1.',
    steps: [
      'Confirm you are on a desktop computer (Windows, macOS, or Linux). Android PWA cannot run the companion.',
      'Start the companion using companion/scripts/start-companion.sh or start-companion.bat.',
      'Verify the port in Connected Services matches the port printed in the terminal (default 47821).',
      'Click Check Companion once — no background polling runs automatically.',
    ],
    autoRetryAllowed: false,
  },
  {
    code: 'pairing_expired',
    title: 'Expired or Rejected Pairing',
    summary: 'Single-use pairing tokens expire after 2 minutes and sessions clear on disconnect or reload.',
    steps: [
      'Stop the companion window with Ctrl+C and start it again to get fresh single-use codes.',
      'Open Connected Services → Advanced: Local Companion Pairing.',
      'Paste the new Challenge ID and Pairing Token, check the explicit approval box, and click Confirm Pair.',
    ],
    autoRetryAllowed: false,
  },
  {
    code: 'browser_unavailable',
    title: 'Browser Automation Unavailable',
    summary: 'The Local Companion is running, but Chromium is not detected on this computer.',
    steps: [
      'Run "npx playwright install chromium" once in the Novel Agent folder.',
      'Restart the companion and click Run Diagnostics again.',
      'Basic PWA features (Assistant, Files, Context Guardian, Diagnostics) continue working without Chromium.',
    ],
    autoRetryAllowed: false,
  },
  {
    code: 'oauth_failed',
    title: 'OAuth Sign-In Failure',
    summary: 'External AI host or provider OAuth handshake did not complete cleanly.',
    steps: [
      'Confirm your Worker HTTPS origin responds HTTP 200 on /.well-known/oauth-authorization-server.',
      'Ensure the redirect URI is registered via dynamic client registration and uses HTTPS.',
      'Cancel and restart the OAuth flow manually — never paste raw refresh tokens into config files.',
    ],
    autoRetryAllowed: false,
  },
  {
    code: 'invalid_config',
    title: 'Invalid Endpoint or Configuration',
    summary: 'The supplied URL or setting failed strict validation (for example, non-HTTPS remote MCP origin).',
    steps: [
      'Remote MCP endpoints must begin with https:// and contain no embedded credentials.',
      'Loopback companion port must be a valid integer between 1 and 65535.',
      'Remove trailing slashes or extra query parameters and re-run diagnostics.',
    ],
    autoRetryAllowed: false,
  },
  {
    code: 'execution_interrupted',
    title: 'Interrupted Task Execution',
    summary: 'A task stopped mid-run (tab reload, timeout, or companion shutdown).',
    steps: [
      'Open Executions → click Scan & Recover Interrupted Tasks.',
      'Inspect the last verified step and outcome evidence before resuming.',
      'Never blindly auto-retry mutating or write actions; verify external state first.',
    ],
    autoRetryAllowed: false,
  },
  {
    code: 'credentials_expired',
    title: 'Expired or Cleared RAM Credentials',
    summary: 'Novel Agent stores API tokens strictly in RAM, so refreshing the page clears them intentionally.',
    steps: [
      'Open Permissions → configure a fresh short-lived read-only token in RAM.',
      'Run the read-only connector test to verify authentication before running tasks.',
      'Revoke unused tokens at the provider side (GitHub / Cloudflare) when finished.',
    ],
    autoRetryAllowed: false,
  },
  {
    code: 'permission_missing',
    title: 'Missing Approval or Blocked Challenge',
    summary: 'An action was blocked because it needs human approval or hit a login/CAPTCHA wall.',
    steps: [
      'Check Permissions for pending single-use approval requests.',
      'If a website requires login or CAPTCHA, complete it manually yourself — Novel Agent never bypasses challenges.',
      'Keep ENABLE_REMOTE_WRITES=false until live remote approval testing is explicitly authorized.',
    ],
    autoRetryAllowed: false,
  },
] as const;

export function getFailureRecoveryGuide(code: FailureRecoveryCode): FailureRecoveryGuide {
  return FAILURE_RECOVERY_GUIDES.find((g) => g.code === code) ?? FAILURE_RECOVERY_GUIDES[0];
}

export interface DiagnosticsInput {
  companionHealth?: CompanionHealthStatus | null;
  companionPaired?: boolean;
  githubTested?: boolean;
  cloudflareTested?: boolean;
  mcpOrigin?: string;
}

/**
 * Produces a unified, truthful diagnostics report across all Novel Agent subsystems.
 * Never claims Connected or Tested without verified runtime evidence.
 */
export function buildUnifiedDiagnosticsReport(input: DiagnosticsInput = {}): UnifiedDiagnosticsReport {
  const checkedAt = Date.now();
  const health = input.companionHealth ?? null;
  const paired = input.companionPaired ?? defaultBrowserCompanionClient.isPaired();
  const hasFileApi = typeof globalThis.File !== 'undefined' && typeof globalThis.Blob !== 'undefined';
  const hasCrypto = typeof globalThis.crypto !== 'undefined' && Boolean(globalThis.crypto.subtle);
  const hasSw = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  const selectedFiles = listSelectedLocalFiles().length;
  const githubToken = hasGitHubSessionToken();
  const cfToken = hasCloudflareSessionToken();
  const cleanOrigin = (input.mcpOrigin ?? '').trim().replace(/\/+$/, '');
  const validMcpHttps = cleanOrigin.startsWith('https://');

  const items: DiagnosticCheckItem[] = [];

  // 1. PWA Availability
  items.push({
    id: 'pwa',
    label: 'PWA & Local Security Runtime',
    state: hasCrypto ? (hasSw ? 'Connected' : 'Configured') : 'Unsupported',
    explanation: hasCrypto
      ? `WebCrypto available${hasSw ? ' and Service Worker supported for offline use' : ' (Service Worker unavailable in this browser)'}.`
      : 'WebCrypto API is missing in this browser; local security features cannot operate.',
  });

  // 2. Local Companion Connection
  if (!health) {
    items.push({
      id: 'companion',
      label: 'Local Companion (127.0.0.1)',
      state: 'Unknown',
      explanation: 'Not checked yet. Click Run Diagnostics to probe 127.0.0.1 loopback safely.',
      recoveryCode: 'companion_offline',
      requiresDesktop: true,
    });
  } else if (!health.running) {
    items.push({
      id: 'companion',
      label: 'Local Companion (127.0.0.1)',
      state: 'Not Configured',
      explanation: 'Companion is offline. Optional on desktop; not required for basic PWA usage.',
      recoveryCode: 'companion_offline',
      requiresDesktop: true,
    });
  } else if (!paired) {
    items.push({
      id: 'companion',
      label: 'Local Companion (127.0.0.1)',
      state: 'Blocked',
      explanation: `Companion is running on port ${health.port}, but explicit one-time pairing is required.`,
      recoveryCode: 'pairing_expired',
      requiresDesktop: true,
    });
  } else {
    items.push({
      id: 'companion',
      label: 'Local Companion (127.0.0.1)',
      state: 'Connected',
      explanation: `Paired securely over loopback 127.0.0.1:${health.port}.`,
      requiresDesktop: true,
    });
  }

  // 3. Pairing Validity
  items.push({
    id: 'pairing',
    label: 'Companion Pairing Session',
    state: paired ? 'Connected' : health?.running ? 'Blocked' : 'Not Configured',
    explanation: paired
      ? 'Active RAM-only pairing session present (clears automatically on disconnect or reload).'
      : health?.running
        ? 'No active pairing session — copy Challenge ID & single-use token from terminal.'
        : 'Pairing becomes available after starting the optional desktop companion.',
    recoveryCode: paired ? undefined : 'pairing_expired',
    requiresDesktop: true,
  });

  // 4. Browser Automation Availability
  const browserOk = Boolean(health?.running && (health.chromiumAvailable === true || health.browserLaunched === true));
  items.push({
    id: 'browser',
    label: 'Browser Automation (Playwright)',
    state: !health ? 'Unknown' : browserOk ? 'Connected' : health.running ? 'Blocked' : 'Not Configured',
    explanation: !health
      ? 'Browser availability depends on the Local Companion health check.'
      : browserOk
        ? `Isolated Playwright Chromium detected${health.platform ? ` (${health.platform})` : ''}.`
        : health.running
          ? 'Chromium binary not detected. Run "npx playwright install chromium" once.'
          : 'Requires the optional desktop Local Companion.',
    recoveryCode: browserOk ? undefined : 'browser_unavailable',
    requiresDesktop: true,
  });

  // 5. GitHub Configuration & Authentication
  items.push({
    id: 'github',
    label: 'GitHub Read-Only Connector',
    state: input.githubTested ? 'Tested' : githubToken ? 'Authenticated' : 'Not Configured',
    explanation: input.githubTested
      ? 'RAM-only GitHub token verified via read-only API check.'
      : githubToken
        ? 'RAM-only GitHub token loaded; run read-only verification to mark Tested.'
        : 'No GitHub token loaded in RAM. Public repo read-only acceptance test still works without a token.',
    recoveryCode: githubToken ? undefined : 'credentials_expired',
  });

  // 6. Cloudflare Configuration
  items.push({
    id: 'cloudflare',
    label: 'Cloudflare Read-Only Connector',
    state: input.cloudflareTested ? 'Tested' : cfToken ? 'Authenticated' : 'Not Configured',
    explanation: input.cloudflareTested
      ? 'Cloudflare token verified read-only. ENABLE_REMOTE_WRITES=false remains enforced.'
      : cfToken
        ? 'RAM-only Cloudflare token loaded; run read-only verification to mark Tested.'
        : 'No Cloudflare API token configured. Remote writes stay permanently disabled (ENABLE_REMOTE_WRITES=false).',
    recoveryCode: cfToken ? undefined : 'credentials_expired',
  });

  // 7. Local Files Capability
  items.push({
    id: 'files',
    label: 'Local Files Connector (RAM-Only)',
    state: hasFileApi ? 'Connected' : 'Unsupported',
    explanation: hasFileApi
      ? `Browser File API ready (${selectedFiles} approved file(s) in RAM). No arbitrary disk access.`
      : 'Browser File API unavailable in this runtime.',
  });

  // 8. MCP Endpoint Configuration
  items.push({
    id: 'mcp_endpoint',
    label: 'Remote MCP Endpoint (/v2/mcp)',
    state: cleanOrigin ? (validMcpHttps ? 'Configured' : 'Blocked') : 'Not Configured',
    explanation: validMcpHttps
      ? `HTTPS origin configured (${cleanOrigin}/v2/mcp). Run Read-Only Acceptance Test to verify discovery.`
      : cleanOrigin
        ? 'Invalid MCP origin — remote MCP URLs must start with https://.'
        : 'No deployed HTTPS Worker origin configured yet (expected before deployment approval).',
    recoveryCode: cleanOrigin && !validMcpHttps ? 'invalid_config' : undefined,
  });

  // 9. AI Host Lifecycle Summary
  const supportedHosts = AI_HOST_COMPATIBILITY_REGISTRY.filter((h) => h.supported);
  const configuredHosts = supportedHosts.filter(
    (h) => evaluateAiHostLifecycle(h, { hasConfiguredOrigin: validMcpHttps }).stage !== 'Registered'
  );
  const consumerGemini = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'gemini_consumer');
  items.push({
    id: 'ai_hosts',
    label: 'AI Hosts Lifecycle Summary',
    state: configuredHosts.length > 0 ? 'Configured' : 'Not Configured',
    explanation: `${supportedHosts.length} MCP-capable hosts registered (${configuredHosts.length} configured with HTTPS origin, 0 live-verified yet). Consumer Gemini remains ${consumerGemini?.supported === false ? 'Unsupported' : 'Unknown'}.`,
  });

  const readyCount = items.filter((i) => i.state === 'Connected' || i.state === 'Tested').length;
  const unsupportedCount = items.filter((i) => i.state === 'Unsupported').length;
  const setupNeededCount = items.filter(
    (i) => i.state === 'Not Configured' || i.state === 'Blocked' || i.state === 'Unknown'
  ).length;

  return {
    checkedAt,
    items,
    readyCount,
    setupNeededCount,
    unsupportedCount,
  };
}

export interface AcceptanceSuiteOptions {
  publicGitHubRepo?: string; // e.g. "tmjain13/Novel-agent-"
  mcpOrigin?: string; // e.g. "https://your-staging.pages.dev"
  companionPublicUrl?: string; // optional https URL when companion is paired
  fetchImpl?: typeof fetch;
}

const VALID_GH_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Runs genuine, strictly read-only acceptance checks with zero external writes.
 * Never fabricates PASS results or substitutes mocks for live API evidence.
 */
export async function runReadOnlyAcceptanceSuite(
  options: AcceptanceSuiteOptions = {}
): Promise<AcceptanceTestResult[]> {
  const fn = options.fetchImpl ?? globalThis.fetch;
  const results: AcceptanceTestResult[] = [];

  // 1. Local Files Connector (real RAM-only check, no disk scan)
  const fStart = Date.now();
  try {
    const hasFileApi = typeof globalThis.File !== 'undefined' && typeof globalThis.Blob !== 'undefined';
    if (!hasFileApi) {
      results.push({
        id: 'files_local',
        name: 'Local Files Connector (Read-Only)',
        status: 'BLOCKED',
        durationMs: Date.now() - fStart,
        evidence: 'File/Blob API unavailable.',
        note: 'Browser runtime lacks File API support.',
      });
    } else {
      const files = listSelectedLocalFiles();
      results.push({
        id: 'files_local',
        name: 'Local Files Connector (Read-Only)',
        status: 'PASS',
        durationMs: Date.now() - fStart,
        evidence: `File API active; ${files.length} user-approved RAM file(s) listed (zero disk paths exposed).`,
        note: 'Verified locally without uploading any file.',
      });
    }
  } catch (err) {
    results.push({
      id: 'files_local',
      name: 'Local Files Connector (Read-Only)',
      status: 'FAIL',
      durationMs: Date.now() - fStart,
      evidence: err instanceof Error ? err.message : 'Local file inspection failed.',
      note: 'Check browser permissions and try again.',
    });
  }

  // 2. Public GitHub Repository Read-Only Check
  const ghStart = Date.now();
  const repoInput = (options.publicGitHubRepo ?? '').trim();
  if (!repoInput) {
    results.push({
      id: 'github_public',
      name: 'GitHub Public Repository (Read-Only)',
      status: 'NOT TESTED',
      durationMs: 0,
      evidence: 'No public owner/repo entered.',
      note: 'Enter a public repository (e.g. tmjain13/Novel-agent-) to run a live unauthenticated GET check.',
    });
  } else if (!VALID_GH_REPO_RE.test(repoInput)) {
    results.push({
      id: 'github_public',
      name: 'GitHub Public Repository (Read-Only)',
      status: 'FAIL',
      durationMs: Date.now() - ghStart,
      evidence: `Invalid repository format "${repoInput}".`,
      note: 'Use exact owner/repo syntax (no URL prefix or spaces).',
    });
  } else if (typeof fn !== 'function') {
    results.push({
      id: 'github_public',
      name: 'GitHub Public Repository (Read-Only)',
      status: 'BLOCKED',
      durationMs: Date.now() - ghStart,
      evidence: 'fetch API unavailable.',
      note: 'Cannot contact api.github.com in this runtime.',
    });
  } else {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6_000);
      const res = await fn(`https://api.github.com/repos/${repoInput}`, {
        method: 'GET',
        headers: { Accept: 'application/vnd.github+json' },
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      if (!res.ok) {
        results.push({
          id: 'github_public',
          name: 'GitHub Public Repository (Read-Only)',
          status: res.status === 403 ? 'BLOCKED' : 'FAIL',
          durationMs: Date.now() - ghStart,
          evidence: `HTTP ${res.status} from api.github.com/repos/${repoInput}`,
          note: res.status === 403 ? 'GitHub rate limit or access policy blocked the request.' : 'Repository not found or unreachable.',
        });
      } else {
        const data = (await res.json()) as Record<string, unknown>;
        results.push({
          id: 'github_public',
          name: 'GitHub Public Repository (Read-Only)',
          status: 'PASS',
          durationMs: Date.now() - ghStart,
          evidence: `HTTP 200 · ${String(data.full_name ?? repoInput)} · default_branch=${String(data.default_branch ?? 'unknown')} · visibility=${String(data.visibility ?? (data.private ? 'private' : 'public'))}`,
          note: 'Live read-only API check succeeded with zero writes.',
        });
      }
    } catch (err) {
      results.push({
        id: 'github_public',
        name: 'GitHub Public Repository (Read-Only)',
        status: 'BLOCKED',
        durationMs: Date.now() - ghStart,
        evidence: err instanceof Error ? err.message : 'Network blocked or offline.',
        note: 'Verify internet access; no fake PASS was recorded.',
      });
    }
  }

  // 3. Browser Companion Read-Only Check
  const bStart = Date.now();
  if (!defaultBrowserCompanionClient.isPaired()) {
    results.push({
      id: 'browser_companion',
      name: 'Browser Companion (Read-Only)',
      status: 'BLOCKED',
      durationMs: Date.now() - bStart,
      evidence: 'Local Companion is offline or not paired.',
      note: 'Start and pair the optional desktop companion in Connected Services to run a live browser check.',
    });
  } else {
    try {
      const listRes = await defaultBrowserCompanionClient.executeCommand<{ sessions?: Array<{ sessionId: string; currentUrl: string | null }> }>({
        command: 'browser.session.list',
      });
      if (!listRes.ok) {
        results.push({
          id: 'browser_companion',
          name: 'Browser Companion (Read-Only)',
          status: 'FAIL',
          durationMs: Date.now() - bStart,
          evidence: listRes.error?.message || `Outcome: ${listRes.outcome}`,
          note: 'Companion rejected or failed the read-only session listing.',
        });
      } else {
        const count = listRes.data?.sessions?.length ?? 0;
        results.push({
          id: 'browser_companion',
          name: 'Browser Companion (Read-Only)',
          status: 'PASS',
          durationMs: Date.now() - bStart,
          evidence: `HMAC-authenticated browser.session.list succeeded (${count} active isolated session(s)).`,
          note: 'Zero website state modified.',
        });
      }
    } catch (err) {
      results.push({
        id: 'browser_companion',
        name: 'Browser Companion (Read-Only)',
        status: 'FAIL',
        durationMs: Date.now() - bStart,
        evidence: err instanceof Error ? err.message : 'Companion command error.',
        note: 'Re-check companion status and pairing validity.',
      });
    }
  }

  // 4. Cloudflare Read-Only Check (only when RAM token is supplied)
  const cfStart = Date.now();
  if (!hasCloudflareSessionToken()) {
    results.push({
      id: 'cloudflare_readonly',
      name: 'Cloudflare Configuration (Read-Only)',
      status: 'NOT TESTED',
      durationMs: 0,
      evidence: 'No RAM-only Cloudflare API token provided.',
      note: 'Load a read-only token in Permissions to run a live verify check. ENABLE_REMOTE_WRITES=false.',
    });
  } else {
    const cfConnector = defaultConnectorRegistry.getConnector(CLOUDFLARE_CONNECTOR_ID);
    if (!cfConnector) {
      results.push({
        id: 'cloudflare_readonly',
        name: 'Cloudflare Configuration (Read-Only)',
        status: 'BLOCKED',
        durationMs: Date.now() - cfStart,
        evidence: 'Cloudflare connector not registered yet.',
        note: 'Open Connected Services first to initialize connectors.',
      });
    } else {
      try {
        const health = await cfConnector.healthCheck();
        const ok = health.healthy && health.authenticationStatus === ConnectorAuthStatus.Connected;
        results.push({
          id: 'cloudflare_readonly',
          name: 'Cloudflare Configuration (Read-Only)',
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - cfStart,
          evidence: health.message,
          note: 'Read-only token verification only; zero Cloudflare resources modified.',
        });
      } catch (err) {
        results.push({
          id: 'cloudflare_readonly',
          name: 'Cloudflare Configuration (Read-Only)',
          status: 'FAIL',
          durationMs: Date.now() - cfStart,
          evidence: err instanceof Error ? err.message : 'Cloudflare check failed.',
          note: 'Verify token scope and network access.',
        });
      }
    }
  }

  // 5. MCP OAuth Discovery Endpoint Check
  const mcpStart = Date.now();
  const cleanOrigin = (options.mcpOrigin ?? '').trim().replace(/\/+$/, '');
  if (!cleanOrigin) {
    results.push({
      id: 'mcp_discovery',
      name: 'MCP OAuth Discovery (/.well-known)',
      status: 'NOT TESTED',
      durationMs: 0,
      evidence: 'No deployed HTTPS Worker origin supplied.',
      note: 'Enter your deployed HTTPS origin (when available) to verify /.well-known/oauth-authorization-server returns JSON.',
    });
  } else if (!cleanOrigin.startsWith('https://')) {
    results.push({
      id: 'mcp_discovery',
      name: 'MCP OAuth Discovery (/.well-known)',
      status: 'FAIL',
      durationMs: Date.now() - mcpStart,
      evidence: `Origin "${cleanOrigin}" does not use HTTPS.`,
      note: 'Remote MCP endpoints strictly require HTTPS.',
    });
  } else {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6_000);
      const discoveryUrl = `${cleanOrigin}/.well-known/oauth-authorization-server`;
      const res = await fn(discoveryUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok) {
        results.push({
          id: 'mcp_discovery',
          name: 'MCP OAuth Discovery (/.well-known)',
          status: 'FAIL',
          durationMs: Date.now() - mcpStart,
          evidence: `HTTP ${res.status} (${contentType || 'unknown'}) from ${discoveryUrl}`,
          note: 'Check Pages Functions routes (_routes.json) and staging Worker deployment.',
        });
      } else if (!contentType.toLowerCase().includes('json')) {
        results.push({
          id: 'mcp_discovery',
          name: 'MCP OAuth Discovery (/.well-known)',
          status: 'FAIL',
          durationMs: Date.now() - mcpStart,
          evidence: `HTTP ${res.status} returned non-JSON (${contentType || 'text/html'}) instead of OAuth metadata.`,
          note: 'SPA fallback likely intercepted /.well-known/* instead of routing to Functions.',
        });
      } else {
        const meta = (await res.json()) as Record<string, unknown>;
        results.push({
          id: 'mcp_discovery',
          name: 'MCP OAuth Discovery (/.well-known)',
          status: 'PASS',
          durationMs: Date.now() - mcpStart,
          evidence: `HTTP 200 JSON · issuer=${String(meta.issuer ?? 'missing')} · PKCE=${Array.isArray(meta.code_challenge_methods_supported) ? meta.code_challenge_methods_supported.join(',') : 'unknown'}`,
          note: 'Live read-only discovery check verified.',
        });
      }
    } catch (err) {
      results.push({
        id: 'mcp_discovery',
        name: 'MCP OAuth Discovery (/.well-known)',
        status: 'BLOCKED',
        durationMs: Date.now() - mcpStart,
        evidence: err instanceof Error ? err.message : 'Discovery request blocked or offline.',
        note: 'Verify origin reachability; no fake PASS recorded.',
      });
    }
  }

  return results;
}

export const GITHUB_CONNECTOR_REF_ID = GITHUB_CONNECTOR_ID;
