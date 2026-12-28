import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Cloud,
  FolderOpen,
  GitBranch,
  Globe,
  Laptop,
  Play,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { defaultConnectorRegistry } from '../../services/agent/connectorRegistry';
import { ConnectorAuthStatus, ConnectorMetadata, ConnectorStatus } from '../../services/agent/connectorTypes';
import {
  CompanionHealthStatus,
  defaultBrowserCompanionClient,
} from '../../services/connectors/browser/browserCompanionClient';
import { CLOUDFLARE_CONNECTOR_ID, hasCloudflareSessionToken } from '../../services/connectors/cloudflare/cloudflareConnector';
import { listSelectedLocalFiles } from '../../services/connectors/files/fileConnector';
import { GITHUB_CONNECTOR_ID, hasGitHubSessionToken } from '../../services/connectors/github/githubConnector';

type GuidedStepStatus = 'pending' | 'running' | 'pass' | 'blocked' | 'fail';

interface GuidedStep {
  id: number;
  label: string;
  status: GuidedStepStatus;
  detail: string;
}

type RemoteVerifyState = 'untested' | 'testing' | 'tested' | 'failed';

interface ConnectionsHubPanelProps {
  connectors: ConnectorMetadata[];
  onOpenPermissions: () => void;
  onConnectorsRefreshed?: (connectors: ConnectorMetadata[]) => void;
}

function detectFileApiAvailable(): boolean {
  return typeof globalThis.File !== 'undefined' && typeof globalThis.Blob !== 'undefined';
}

function detectAndroidBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /android/i.test(navigator.userAgent || '');
}

const INITIAL_GUIDED_STEPS: GuidedStep[] = [
  { id: 1, label: 'Check local companion', status: 'pending', detail: 'Not run yet.' },
  { id: 2, label: 'Check browser availability', status: 'pending', detail: 'Not run yet.' },
  { id: 3, label: 'Run safe read-only browser task', status: 'pending', detail: 'Not run yet.' },
  { id: 4, label: 'Verify result', status: 'pending', detail: 'Not run yet.' },
  { id: 5, label: 'Execution report', status: 'pending', detail: 'Not run yet.' },
];

export const ConnectionsHubPanel: React.FC<ConnectionsHubPanelProps> = ({
  connectors,
  onOpenPermissions,
  onConnectorsRefreshed,
}) => {
  const [companionHealth, setCompanionHealth] = useState<CompanionHealthStatus | null>(null);
  const [checkingCompanion, setCheckingCompanion] = useState(false);

  const [githubVerify, setGithubVerify] = useState<RemoteVerifyState>('untested');
  const [githubDetail, setGithubDetail] = useState<string>('');
  const [cfVerify, setCfVerify] = useState<RemoteVerifyState>('untested');
  const [cfDetail, setCfDetail] = useState<string>('');

  const [guidedRunning, setGuidedRunning] = useState(false);
  const [guidedSteps, setGuidedSteps] = useState<GuidedStep[]>(INITIAL_GUIDED_STEPS);
  const [guidedReport, setGuidedReport] = useState<string | null>(null);

  // Collapsible manual pairing controls
  const [portInput, setPortInput] = useState(String(defaultBrowserCompanionClient.getPort()));
  const [challengeId, setChallengeId] = useState('');
  const [oneTimeToken, setOneTimeToken] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [pairMessage, setPairMessage] = useState<string | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);

  const isAndroid = useMemo(() => detectAndroidBrowser(), []);
  const filesApiAvailable = useMemo(() => detectFileApiAvailable(), []);
  const selectedFileCount = listSelectedLocalFiles().length;

  const githubHasToken = hasGitHubSessionToken();
  const cfHasToken = hasCloudflareSessionToken();
  const companionPaired = companionHealth?.paired ?? defaultBrowserCompanionClient.isPaired();
  const companionConnected = Boolean(companionHealth?.running && companionPaired);
  const browserAvailable = Boolean(
    companionHealth?.running && (companionHealth.chromiumAvailable === true || companionHealth.browserLaunched === true)
  );

  const githubStatusLabel: string =
    githubVerify === 'tested'
      ? 'Tested'
      : githubHasToken
        ? githubVerify === 'failed'
          ? 'Configured'
          : 'Authenticated'
        : 'Not Configured';

  const cfStatusLabel: string =
    cfVerify === 'tested'
      ? 'Tested'
      : cfHasToken
        ? cfVerify === 'failed'
          ? 'Configured'
          : 'Authenticated'
        : 'Not Configured';

  const refreshRegistrySnapshot = () => {
    onConnectorsRefreshed?.(defaultConnectorRegistry.listConnectors());
  };

  const handleCheckCompanion = async (): Promise<CompanionHealthStatus> => {
    setCheckingCompanion(true);
    setPairMessage(null);
    try {
      const parsedPort = Number(portInput);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535) {
        defaultBrowserCompanionClient.setPort(parsedPort);
      }
      const status = await defaultBrowserCompanionClient.checkHealth();
      setCompanionHealth(status);
      return status;
    } finally {
      setCheckingCompanion(false);
    }
  };

  const handleVerifyRemoteConnector = async (
    connectorId: string,
    setState: (s: RemoteVerifyState) => void,
    setDetail: (d: string) => void
  ) => {
    setState('testing');
    setDetail('');
    try {
      const connector = defaultConnectorRegistry.getConnector(connectorId);
      if (!connector) {
        setState('failed');
        setDetail('Connector is not registered yet.');
        return;
      }
      const health = await connector.healthCheck();
      refreshRegistrySnapshot();
      if (health.healthy && health.authenticationStatus === ConnectorAuthStatus.Connected) {
        setState('tested');
        setDetail(health.message);
      } else {
        setState('failed');
        setDetail(health.message || 'Authentication check failed.');
      }
    } catch (err) {
      setState('failed');
      setDetail(err instanceof Error ? err.message : 'Verification failed.');
    }
  };

  const handlePair = async () => {
    setPairingBusy(true);
    setPairMessage(null);
    try {
      const parsedPort = Number(portInput);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535) {
        defaultBrowserCompanionClient.setPort(parsedPort);
      }
      const res = await defaultBrowserCompanionClient.confirmPair({
        challengeId,
        oneTimeToken,
        userConfirmed: confirmChecked,
      });
      setOneTimeToken('');
      setConfirmChecked(false);
      setPairMessage(`Paired until ${new Date(res.expiresAt).toLocaleTimeString()} (RAM-only session).`);
      await handleCheckCompanion();
    } catch (err) {
      setPairMessage(err instanceof Error ? err.message : 'Pairing failed.');
    } finally {
      setPairingBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setPairingBusy(true);
    try {
      await defaultBrowserCompanionClient.disconnect();
      setPairMessage('Companion disconnected and local RAM credentials cleared.');
      await handleCheckCompanion();
    } finally {
      setPairingBusy(false);
    }
  };

  const handleRunGuidedTest = async () => {
    setGuidedRunning(true);
    setGuidedReport(null);
    const steps: GuidedStep[] = INITIAL_GUIDED_STEPS.map((s) => ({ ...s }));
    const updateStep = (id: number, status: GuidedStepStatus, detail: string) => {
      const idx = steps.findIndex((s) => s.id === id);
      if (idx !== -1) steps[idx] = { ...steps[idx], status, detail };
      setGuidedSteps([...steps]);
    };

    try {
      // Step 1: Check local companion
      updateStep(1, 'running', 'Checking 127.0.0.1 loopback /health…');
      const health = await handleCheckCompanion();
      if (!health.running) {
        updateStep(1, 'fail', 'Offline — Local Companion is not running on loopback.');
        updateStep(2, 'blocked', 'Unavailable until the Local Companion is started.');
        updateStep(3, 'blocked', 'Skipped — no running companion to execute browser task.');
        updateStep(4, 'blocked', 'Not executed (offline).');
        const report =
          'Result: Disconnected (Offline). No fake browser task was run. PWA remains usable for Assistant, local files, and configured connectors.';
        updateStep(5, 'pass', report);
        setGuidedReport(report);
        return;
      }
      updateStep(
        1,
        'pass',
        health.paired
          ? `Connected & paired on 127.0.0.1:${health.port}.`
          : `Running on 127.0.0.1:${health.port} (not yet paired).`
      );

      // Step 2: Check browser availability
      updateStep(2, 'running', 'Checking Chromium availability…');
      const hasBrowser = health.chromiumAvailable === true || health.browserLaunched === true;
      if (!hasBrowser) {
        updateStep(2, 'fail', 'Chromium executable not detected on companion host.');
        updateStep(3, 'blocked', 'Skipped — browser binary unavailable.');
        updateStep(4, 'blocked', 'Not verified.');
        const report = `Result: Companion running on port ${health.port}, but Chromium is unavailable. Install Chromium manually (npx playwright install chromium).`;
        updateStep(5, 'pass', report);
        setGuidedReport(report);
        return;
      }
      updateStep(
        2,
        'pass',
        health.browserLaunched
          ? `Browser available (active sessions: ${health.activeBrowserSessions}).`
          : 'Browser executable detected (isolated context ready on demand).'
      );

      // Step 3: Run safe read-only browser task
      if (!health.paired) {
        updateStep(3, 'blocked', 'Pairing required before sending signed read-only commands.');
        updateStep(4, 'blocked', 'Skipped until paired in Advanced Pairing below.');
        const report = `Result: Companion & Chromium detected on port ${health.port}, awaiting explicit one-time pairing confirmation.`;
        updateStep(5, 'pass', report);
        setGuidedReport(report);
        return;
      }

      updateStep(3, 'running', 'Running read-only browser.session.list check…');
      const listRes = await defaultBrowserCompanionClient.executeCommand<{
        sessions?: Array<{ sessionId: string; currentUrl: string | null }>;
      }>({ command: 'browser.session.list' });

      if (!listRes.ok) {
        updateStep(3, 'fail', listRes.error?.message || 'Read-only command failed.');
        updateStep(4, 'fail', `Outcome: ${listRes.outcome}`);
        const report = `Result: Read-only check failed (${listRes.outcome}).`;
        updateStep(5, 'fail', report);
        setGuidedReport(report);
        return;
      }

      const sessions = listRes.data?.sessions ?? [];
      const activeWithUrl = sessions.find((s) => Boolean(s.currentUrl));

      if (activeWithUrl) {
        updateStep(3, 'running', 'Inspecting safe metadata on active isolated tab…');
        const metaRes = await defaultBrowserCompanionClient.executeCommand<{
          origin?: string;
          title?: string;
          authChallengeDetected?: boolean;
          captchaDetected?: boolean;
          loginRequired?: boolean;
        }>({ command: 'browser.page.metadata', sessionId: activeWithUrl.sessionId });

        if (!metaRes.ok) {
          updateStep(3, 'fail', metaRes.error?.message || 'Metadata read failed.');
          updateStep(4, 'fail', `Outcome: ${metaRes.outcome}`);
          const report = `Result: Metadata inspection failed (${metaRes.outcome}).`;
          updateStep(5, 'fail', report);
          setGuidedReport(report);
          return;
        }

        const challenge = metaRes.data?.authChallengeDetected === true;
        updateStep(3, 'pass', `Read metadata for ${metaRes.data?.origin || 'active tab'}.`);
        updateStep(
          4,
          challenge ? 'blocked' : metaRes.verification?.verified ? 'pass' : 'fail',
          challenge
            ? 'Challenge/login wall detected — human intervention required (never bypassed).'
            : metaRes.verification?.summary || 'Metadata verified.'
        );
        const report = challenge
          ? `Result: Companion & Browser verified. Active page (${metaRes.data?.origin || 'unknown'}) requires human login/CAPTCHA.`
          : `Result: PASS — Verified safe read-only metadata read on ${metaRes.data?.origin || 'active tab'} (${metaRes.data?.title || 'untitled'}).`;
        updateStep(5, challenge ? 'blocked' : 'pass', report);
        setGuidedReport(report);
        return;
      }

      updateStep(3, 'pass', `Verified HMAC-signed session listing (0 active tabs with URL).`);
      updateStep(4, 'pass', 'Loopback auth, origin validation, and read-only routing verified.');
      const report = `Result: PASS — Local Companion & Chromium are ready on 127.0.0.1:${health.port}. Open an isolated session on an approved HTTPS origin to inspect pages.`;
      updateStep(5, 'pass', report);
      setGuidedReport(report);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Guided test failed.';
      const report = `Result: FAIL — ${msg}`;
      updateStep(5, 'fail', report);
      setGuidedReport(report);
    } finally {
      setGuidedRunning(false);
    }
  };

  const statusTone = (status: string) => {
    if (status === 'Connected' || status === 'Available' || status === 'Tested') {
      return 'text-emerald-700 dark:text-emerald-400';
    }
    if (status === 'Authenticated' || status === 'Configured') {
      return 'text-amber-700 dark:text-amber-400';
    }
    return 'text-zinc-500 dark:text-zinc-400';
  };

  const stepIcon = (status: GuidedStepStatus) => {
    if (status === 'pass') return <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />;
    if (status === 'fail') return <XCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />;
    if (status === 'blocked') return <CircleAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />;
    if (status === 'running') return <RefreshCw className="w-4 h-4 text-zinc-600 dark:text-zinc-300 animate-spin shrink-0" />;
    return <span className="w-4 h-4 rounded-full border border-zinc-300 dark:border-zinc-700 inline-block shrink-0" />;
  };

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-xl sm:text-2xl font-semibold">Connected Services</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Truthful local-first connection states. No background polling, no fake readiness, and RAM-only secrets.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCheckCompanion()}
            disabled={checkingCompanion}
            className="min-h-[40px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-semibold flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingCompanion ? 'animate-spin' : ''}`} />
            Check Companion
          </button>
          <button
            type="button"
            onClick={onOpenPermissions}
            className="min-h-[40px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold whitespace-nowrap"
          >
            Configure Tokens &amp; Grants
          </button>
        </div>
      </div>

      {/* Truthful 5-Service Connection Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3" aria-label="Connection status cards">
        <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold flex items-center gap-2">
              <Laptop className="w-4 h-4 text-zinc-500" />
              Local Companion
            </span>
            <span className={`text-xs font-semibold ${statusTone(companionConnected ? 'Connected' : 'Disconnected')}`}>
              {companionConnected ? 'Connected' : 'Disconnected'}
            </span>
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            {companionHealth
              ? companionHealth.running && !companionPaired
                ? `Running on 127.0.0.1:${companionHealth.port} — awaiting pairing.`
                : companionHealth.message
              : 'Not checked yet. Click Check Companion to probe 127.0.0.1 loopback.'}
          </p>
        </div>

        <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold flex items-center gap-2">
              <Globe className="w-4 h-4 text-zinc-500" />
              Browser
            </span>
            <span className={`text-xs font-semibold ${statusTone(browserAvailable ? 'Available' : 'Unavailable')}`}>
              {browserAvailable ? 'Available' : 'Unavailable'}
            </span>
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            {browserAvailable
              ? `Isolated Playwright Chromium ready${companionHealth?.platform ? ` (${companionHealth.platform})` : ''}.`
              : 'Requires the optional user-started Local Companion with Chromium installed.'}
          </p>
        </div>

        <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold flex items-center gap-2">
              <GitBranch className="w-4 h-4 text-zinc-500" />
              GitHub
            </span>
            <span className={`text-xs font-semibold ${statusTone(githubStatusLabel)}`}>
              {githubStatusLabel}
            </span>
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            {githubDetail ||
              (githubHasToken
                ? 'RAM-only session token loaded. Run Test to verify read-only API access.'
                : 'No session token configured. Read-only mode when connected.')}
          </p>
          {githubHasToken && (
            <button
              type="button"
              disabled={githubVerify === 'testing'}
              onClick={() => void handleVerifyRemoteConnector(GITHUB_CONNECTOR_ID, setGithubVerify, setGithubDetail)}
              className="min-h-[36px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              {githubVerify === 'testing' ? 'Testing…' : 'Test Read-Only'}
            </button>
          )}
        </div>

        <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold flex items-center gap-2">
              <FolderOpen className="w-4 h-4 text-zinc-500" />
              Files
            </span>
            <span className={`text-xs font-semibold ${statusTone(filesApiAvailable ? 'Available' : 'Unavailable')}`}>
              {filesApiAvailable ? 'Available' : 'Unavailable'}
            </span>
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            {filesApiAvailable
              ? `Local RAM-only file picker ready (${selectedFileCount} selected). No arbitrary disk paths.`
              : 'Browser File API unavailable in this runtime.'}
          </p>
        </div>

        <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold flex items-center gap-2">
              <Cloud className="w-4 h-4 text-zinc-500" />
              Cloudflare
            </span>
            <span className={`text-xs font-semibold ${statusTone(cfStatusLabel)}`}>
              {cfStatusLabel}
            </span>
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            {cfDetail ||
              (cfHasToken
                ? 'RAM-only API token loaded. Remote writes stay disabled (ENABLE_REMOTE_WRITES=false).'
                : 'No API token configured. Staging/read-only inspection only.')}
          </p>
          {cfHasToken && (
            <button
              type="button"
              disabled={cfVerify === 'testing'}
              onClick={() => void handleVerifyRemoteConnector(CLOUDFLARE_CONNECTOR_ID, setCfVerify, setCfDetail)}
              className="min-h-[36px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              {cfVerify === 'testing' ? 'Testing…' : 'Test Read-Only'}
            </button>
          )}
        </div>

        <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/60 space-y-1.5">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <ShieldCheck className="w-4 h-4 text-zinc-500" />
            Platform Limits
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Desktop (Windows, macOS, Linux) supports the optional 127.0.0.1 companion. Android PWA cannot control the phone OS directly.
            {isAndroid ? ' (Android device detected.)' : ''}
          </p>
        </div>
      </div>

      {/* Guided First-Run Test */}
      <section
        aria-label="Guided first-run connection test"
        className="p-4 sm:p-5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm sm:text-base font-semibold">Guided First-Run Test</h2>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Safely verifies local companion connectivity, browser availability, and a read-only check without modifying any site.
            </p>
          </div>
          <button
            type="button"
            disabled={guidedRunning}
            onClick={() => void handleRunGuidedTest()}
            className="min-h-[40px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
          >
            <Play className="w-3.5 h-3.5" />
            {guidedRunning ? 'Running Test…' : 'Run Guided First-Run Test'}
          </button>
        </div>

        <ol className="space-y-2">
          {guidedSteps.map((step) => (
            <li
              key={step.id}
              className="flex items-start gap-2.5 text-xs p-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/50"
            >
              {stepIcon(step.status)}
              <div className="min-w-0">
                <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                  {step.id}. {step.label}
                </div>
                <div className="text-zinc-600 dark:text-zinc-400 break-words">{step.detail}</div>
              </div>
            </li>
          ))}
        </ol>

        {guidedReport && (
          <div className="p-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-xs text-zinc-800 dark:text-zinc-200 break-words">
            {guidedReport}
          </div>
        )}
      </section>

      {/* Collapsible Manual Companion Pairing & Diagnostics */}
      <details className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
        <summary className="cursor-pointer list-none p-4 flex items-center justify-between text-sm font-semibold min-h-[44px]">
          <span>Advanced: Local Companion Pairing &amp; Diagnostics</span>
          <ChevronDown className="w-4 h-4 text-zinc-500" />
        </summary>
        <div className="px-4 pb-4 space-y-3 border-t border-zinc-200 dark:border-zinc-800 pt-3">
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Start manually on desktop with <code className="px-1 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800">npx tsx companion/src/index.ts</code>.
            Tokens remain in RAM only and clear on disconnect or reload.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <label className="text-xs space-y-1">
              <span className="font-medium">Loopback Port</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
                className="w-full min-h-[40px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="font-medium">Challenge ID</span>
              <input
                type="text"
                value={challengeId}
                onChange={(e) => setChallengeId(e.target.value)}
                placeholder="chal_..."
                className="w-full min-h-[40px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="font-medium">One-Time Pairing Token</span>
              <input
                type="password"
                value={oneTimeToken}
                onChange={(e) => setOneTimeToken(e.target.value)}
                placeholder="Single-use token"
                autoComplete="off"
                className="w-full min-h-[40px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-xs"
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300 min-h-[36px]">
            <input
              type="checkbox"
              checked={confirmChecked}
              onChange={(e) => setConfirmChecked(e.target.checked)}
              className="w-4 h-4"
            />
            I explicitly approve pairing this browser origin with my local companion on 127.0.0.1.
          </label>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={pairingBusy || !challengeId.trim() || !oneTimeToken.trim() || !confirmChecked}
              onClick={() => void handlePair()}
              className="min-h-[40px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold disabled:opacity-50"
            >
              Confirm Pair
            </button>
            <button
              type="button"
              disabled={pairingBusy || !companionPaired}
              onClick={() => void handleDisconnect()}
              className="min-h-[40px] px-4 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-semibold disabled:opacity-50"
            >
              Disconnect
            </button>
          </div>

          {pairMessage && (
            <p className="text-xs text-zinc-700 dark:text-zinc-300 break-words">{pairMessage}</p>
          )}
        </div>
      </details>

      {/* Collapsible Full Registered Connectors List (preserves previous view) */}
      <details className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
        <summary className="cursor-pointer list-none p-4 flex items-center justify-between text-sm font-semibold min-h-[44px]">
          <span>All Registered Connectors ({connectors.length})</span>
          <ChevronDown className="w-4 h-4 text-zinc-500" />
        </summary>
        <div className="px-4 pb-4 border-t border-zinc-200 dark:border-zinc-800 pt-3">
          {connectors.length === 0 ? (
            <p className="text-xs text-zinc-500 p-3 border border-dashed border-zinc-300 dark:border-zinc-700 rounded-lg">
              Loading registered connectors...
            </p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {connectors.map((c) => {
                const connected = c.status === ConnectorStatus.Connected;
                return (
                  <div
                    key={c.connectorId}
                    className="p-3.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/50 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">{c.name}</span>
                      <span className={`text-xs font-medium ${connected ? 'text-emerald-700 dark:text-emerald-400' : 'text-zinc-500 dark:text-zinc-400'}`}>
                        {connected ? 'Connected' : 'Disconnected'}
                      </span>
                    </div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400">
                      {c.provider} · {c.capabilityIds.length} capabilities · {c.executionEnvironment}
                    </div>
                    {c.limitations[0] && (
                      <p className="text-xs text-zinc-600 dark:text-zinc-400">{c.limitations[0]}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </details>
    </div>
  );
};
