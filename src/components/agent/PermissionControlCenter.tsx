import React, { useCallback, useEffect, useState } from 'react';
import {
  ShieldCheck,
  Plug,
  Layers,
  KeyRound,
  History,
  CheckCircle2,
  XCircle,
  RefreshCw,
  Globe,
} from 'lucide-react';
import { UniversalConnectionCenter } from './UniversalConnectionCenter';
import { AgentAuditEventType, AgentAuditRecord, defaultAgentAuditLog } from '../../services/agent/agentAuditLog';
import {
  createHumanApprovalContext,
  defaultApprovalService,
  ExtendedApprovalRecord,
} from '../../services/agent/approvalService';
import {
  defaultCapabilityRegistry,
  UniversalCapabilityDescriptor,
} from '../../services/agent/capabilityRegistry';
import { defaultConnectorRegistry } from '../../services/agent/connectorRegistry';
import { ensureBuiltInLocalConnectorReady } from '../../services/agent/connectorSdk';
import { ConnectorMetadata, ConnectorStatus } from '../../services/agent/connectorTypes';
import { RiskLevel } from '../../services/agent/contracts';
import { defaultPermissionEngine } from '../../services/agent/permissionEngine';
import {
  CapabilityAvailability,
  GranularPermissionGrant,
} from '../../services/agent/permissionTypes';
import {
  BROWSER_AUTOMATION_STATUS,
  BROWSER_PWA_LIMITATIONS,
} from '../../services/connectors/browser/browserAutomationTypes';
import {
  CompanionActionEvidence,
  CompanionHealthStatus,
  CompanionSessionSnapshot,
  defaultBrowserCompanionClient,
  PendingCompanionRequest,
} from '../../services/connectors/browser/browserCompanionClient';
import { BROWSER_COMPANION_CONNECTOR_ID } from '../../services/connectors/browser/browserConnector';
import {
  CLOUDFLARE_CONNECTOR_ID,
  setCloudflareSessionToken,
} from '../../services/connectors/cloudflare/cloudflareConnector';
import {
  listSelectedLocalFiles,
  registerSelectedLocalFile,
  removeSelectedLocalFile,
} from '../../services/connectors/files/fileConnector';
import { LocalFileHandle } from '../../services/connectors/files/fileTypes';
import {
  GITHUB_CONNECTOR_ID,
  setGitHubSessionToken,
} from '../../services/connectors/github/githubConnector';
import {
  dismissPendingConnectionRequest,
  ensurePhase4ConnectorsRegistered,
  listPendingConnectionRequests,
  PendingConnectionRequest,
  registerOpenApiConnectorFromJson,
} from '../../services/connectors/phase4Registry';

type ControlTab = 'services' | 'connections' | 'capabilities' | 'permissions' | 'approvals' | 'history';

const LOCAL_USER_ID = 'local_user';

const RISK_BADGE_CLASSES: Record<RiskLevel, string> = {
  [RiskLevel.Low]: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
  [RiskLevel.Medium]: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  [RiskLevel.High]: 'bg-orange-100 text-orange-800 dark:bg-orange-950/60 dark:text-orange-300',
  [RiskLevel.Critical]: 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300',
};

const AVAIL_BADGE_CLASSES: Record<CapabilityAvailability, string> = {
  [CapabilityAvailability.Available]: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
  [CapabilityAvailability.Unavailable]: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
  [CapabilityAvailability.Disconnected]: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  [CapabilityAvailability.RequiresAuthentication]: 'bg-orange-100 text-orange-800 dark:bg-orange-950/60 dark:text-orange-300',
  [CapabilityAvailability.RequiresPermission]: 'bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300',
  [CapabilityAvailability.Disabled]: 'bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400',
};

export const PermissionControlCenter: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ControlTab>('services');
  const [connectors, setConnectors] = useState<ConnectorMetadata[]>([]);
  const [capabilities, setCapabilities] = useState<UniversalCapabilityDescriptor[]>([]);
  const [grants, setGrants] = useState<GranularPermissionGrant[]>([]);
  const [approvals, setApprovals] = useState<ExtendedApprovalRecord[]>([]);
  const [auditEvents, setAuditEvents] = useState<AgentAuditRecord[]>([]);
  const [capSearch, setCapSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // RAM-only credential inputs — cleared immediately on connect and NEVER persisted to storage
  const [githubTokenInput, setGithubTokenInput] = useState('');
  const [cloudflareTokenInput, setCloudflareTokenInput] = useState('');
  const [openApiJsonInput, setOpenApiJsonInput] = useState('');
  const [openApiAuthType, setOpenApiAuthType] = useState<'none' | 'bearer' | 'apiKeyHeader'>('none');
  const [openApiHeaderName, setOpenApiHeaderName] = useState('X-Api-Key');
  const [openApiSecretInput, setOpenApiSecretInput] = useState('');
  const [selectedFiles, setSelectedFiles] = useState<Array<Omit<LocalFileHandle, 'bytes'>>>([]);
  const [connectionRequests, setConnectionRequests] = useState<PendingConnectionRequest[]>([]);

  // Optional Local Execution Companion (RAM-only pairing token — never persisted)
  const [companionPortInput, setCompanionPortInput] = useState(String(defaultBrowserCompanionClient.getPort()));
  const [companionChallengeInput, setCompanionChallengeInput] = useState('');
  const [companionTokenInput, setCompanionTokenInput] = useState('');
  const [companionHealth, setCompanionHealth] = useState<CompanionHealthStatus | null>(null);
  const [companionSessions, setCompanionSessions] = useState<CompanionSessionSnapshot[]>([]);
  const [companionActions, setCompanionActions] = useState<CompanionActionEvidence[]>([]);
  const [companionRequests, setCompanionRequests] = useState<PendingCompanionRequest[]>([]);

  const refreshAll = useCallback(async () => {
    setErrorMessage(null);
    try {
      await ensureBuiltInLocalConnectorReady();
      await ensurePhase4ConnectorsRegistered(defaultConnectorRegistry, LOCAL_USER_ID);
      setConnectors(defaultConnectorRegistry.listConnectors());
      setCapabilities(defaultCapabilityRegistry.listCapabilities());
      setSelectedFiles(listSelectedLocalFiles());
      setConnectionRequests(listPendingConnectionRequests(LOCAL_USER_ID));
      setCompanionRequests(defaultBrowserCompanionClient.listPendingRequests(LOCAL_USER_ID));
      setCompanionActions(defaultBrowserCompanionClient.getRecentActions());
      const [gList, aList, hList] = await Promise.all([
        defaultPermissionEngine.listGrants({ userId: LOCAL_USER_ID }),
        defaultApprovalService.getPendingApprovals({ userId: LOCAL_USER_ID }),
        defaultAgentAuditLog.list({ userId: LOCAL_USER_ID, limit: 50 }),
      ]);
      setGrants(gList);
      setApprovals(aList);
      setAuditEvents(hList);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to load execution permissions.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    const unsub = defaultCapabilityRegistry.subscribe(() => {
      setCapabilities(defaultCapabilityRegistry.listCapabilities());
    });
    return () => {
      unsub();
    };
  }, [refreshAll]);

  const handleToggleConnector = async (conn: ConnectorMetadata) => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      if (conn.status === ConnectorStatus.Connected) {
        await defaultConnectorRegistry.disconnectConnector(conn.connectorId, LOCAL_USER_ID);
        setStatusMessage(`Disconnected "${conn.name}".`);
      } else {
        await defaultConnectorRegistry.connectConnector(conn.connectorId);
        setStatusMessage(`Connected "${conn.name}".`);
      }
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Connector state update failed.');
    }
  };

  const handleToggleCapability = async (cap: UniversalCapabilityDescriptor) => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      if (cap.enabled) {
        defaultCapabilityRegistry.disableCapability(cap.id);
        await defaultAgentAuditLog.record({
          auditType: AgentAuditEventType.CapabilityDisabled,
          userId: LOCAL_USER_ID,
          clientId: 'local_ui',
          connectorId: cap.connectorId,
          capabilityId: cap.id,
          decision: 'disabled',
        });
        setStatusMessage(`Disabled capability "${cap.name}".`);
      } else {
        const connected = defaultConnectorRegistry.isConnected(cap.connectorId);
        defaultCapabilityRegistry.enableCapability(cap.id, connected);
        await defaultAgentAuditLog.record({
          auditType: AgentAuditEventType.CapabilityEnabled,
          userId: LOCAL_USER_ID,
          clientId: 'local_ui',
          connectorId: cap.connectorId,
          capabilityId: cap.id,
          decision: 'enabled',
        });
        setStatusMessage(`Enabled capability "${cap.name}".`);
      }
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not update capability.');
    }
  };

  const handleRevokeGrant = async (grantId: string) => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      await defaultPermissionEngine.revokePermission(grantId, LOCAL_USER_ID);
      setStatusMessage('Permission grant revoked immediately.');
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to revoke permission.');
    }
  };

  const handleApprovalDecision = async (approvalId: string, accept: boolean) => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const humanCtx = createHumanApprovalContext(LOCAL_USER_ID);
      if (accept) {
        await defaultApprovalService.acceptApproval(approvalId, humanCtx);
        setStatusMessage('Single-use human approval recorded.');
      } else {
        await defaultApprovalService.rejectApproval(approvalId, humanCtx, 'Rejected by user in Approval Center.');
        setStatusMessage('Approval request rejected.');
      }
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Approval decision failed.');
    }
  };

  const handleConnectRamToken = async (connectorId: string, rawToken: string, clearInput: () => void) => {
    setStatusMessage(null);
    setErrorMessage(null);
    const trimmed = rawToken.trim();
    if (!trimmed) {
      setErrorMessage('Paste a scoped user-owned token first (stored in RAM only).');
      return;
    }
    try {
      if (connectorId === GITHUB_CONNECTOR_ID) setGitHubSessionToken(trimmed);
      else if (connectorId === CLOUDFLARE_CONNECTOR_ID) setCloudflareSessionToken(trimmed);
      clearInput();
      const report = await defaultConnectorRegistry.connectConnector(connectorId);
      if (report.healthy) {
        setStatusMessage(`Connected "${connectorId}" (RAM-only token; clears on disconnect/reload).`);
      } else {
        setErrorMessage(report.message);
      }
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to connect with RAM-only token.');
    }
  };

  const handleImportOpenApi = async () => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const auth =
        openApiAuthType === 'none'
          ? ({ type: 'none' } as const)
          : openApiAuthType === 'bearer'
            ? ({ type: 'bearer' } as const)
            : ({ type: 'apiKeyHeader', headerName: openApiHeaderName.trim() || 'X-Api-Key' } as const);
      const secret = openApiSecretInput.trim() || null;
      setOpenApiSecretInput('');
      const meta = await registerOpenApiConnectorFromJson({
        rawSpecJson: openApiJsonInput,
        auth,
        ramSecret: secret,
        userId: LOCAL_USER_ID,
      });
      setOpenApiJsonInput('');
      setStatusMessage(`Imported OpenAPI connector "${meta.name}" (${meta.capabilityIds.length} operations).`);
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'OpenAPI JSON import failed.');
    }
  };

  const handleLocalFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const buffer = await file.arrayBuffer();
      const handle = await registerSelectedLocalFile({
        name: file.name,
        mimeType: file.type,
        bytes: new Uint8Array(buffer),
      });
      setStatusMessage(`Selected "${handle.safeName}" (${handle.kind.toUpperCase()}, SHA-256 ${handle.sha256.slice(0, 12)}…).`);
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not register selected file.');
    }
  };

  const handleCheckCompanionStatus = async () => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const parsedPort = Number(companionPortInput.trim());
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535) {
        defaultBrowserCompanionClient.setPort(parsedPort);
      }
      const status = await defaultBrowserCompanionClient.checkHealth();
      setCompanionHealth(status);
      if (status.running && status.paired) {
        const res = await defaultBrowserCompanionClient.executeCommand<{ sessions: CompanionSessionSnapshot[] }>({
          command: 'browser.session.list',
        });
        setCompanionSessions(res.data?.sessions ?? []);
      } else {
        setCompanionSessions([]);
      }
      setCompanionActions(defaultBrowserCompanionClient.getRecentActions());
      setStatusMessage(status.message);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Companion status check failed.');
    }
  };

  const handlePairCompanion = async () => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const parsedPort = Number(companionPortInput.trim());
      defaultBrowserCompanionClient.setPort(parsedPort);
      const token = companionTokenInput.trim();
      setCompanionTokenInput('');
      await defaultBrowserCompanionClient.confirmPair({
        challengeId: companionChallengeInput.trim(),
        oneTimeToken: token,
        userConfirmed: true,
      });
      setCompanionChallengeInput('');
      await defaultConnectorRegistry.connectConnector(BROWSER_COMPANION_CONNECTOR_ID);
      await handleCheckCompanionStatus();
      await refreshAll();
      setStatusMessage('Paired with Local Execution Companion (RAM-only session secret).');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Companion pairing failed.');
    }
  };

  const handleDisconnectCompanion = async (stopProcess = false) => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      if (stopProcess) {
        await defaultBrowserCompanionClient.stopCompanion();
        setStatusMessage('Sent stop signal to Local Execution Companion and cleared pairing secret.');
      } else {
        await defaultConnectorRegistry.disconnectConnector(BROWSER_COMPANION_CONNECTOR_ID, LOCAL_USER_ID);
        setStatusMessage('Disconnected from Local Execution Companion and cleared pairing secret.');
      }
      setCompanionSessions([]);
      setCompanionHealth(null);
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not disconnect companion.');
    }
  };

  const handleRevokeCompanionSession = async (sessionId: string) => {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      await defaultBrowserCompanionClient.executeCommand({
        command: 'browser.session.close',
        sessionId,
      });
      setStatusMessage(`Closed browser session "${sessionId}".`);
      await handleCheckCompanionStatus();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not close browser session.');
    }
  };

  const filteredCaps = capabilities.filter((c) => {
    const q = capSearch.trim().toLowerCase();
    if (!q) return true;
    return `${c.id} ${c.name} ${c.description} ${c.category} ${c.tags.join(' ')}`
      .toLowerCase()
      .includes(q);
  });

  const tabs: Array<{ id: ControlTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'services', label: 'Connected Services', icon: <Plug className="w-3.5 h-3.5" />, badge: connectors.length },
    { id: 'connections', label: 'AI Hosts & Identity', icon: <Globe className="w-3.5 h-3.5" /> },
    { id: 'capabilities', label: 'Capability Explorer', icon: <Layers className="w-3.5 h-3.5" />, badge: capabilities.length },
    { id: 'permissions', label: 'Permission Center', icon: <KeyRound className="w-3.5 h-3.5" />, badge: grants.filter((g) => !g.revokedAt && g.expiresAt > Date.now()).length },
    { id: 'approvals', label: 'Approval Center', icon: <ShieldCheck className="w-3.5 h-3.5" />, badge: approvals.length },
    { id: 'history', label: 'Security History', icon: <History className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            Capabilities, Permissions &amp; Human Approvals
          </h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Inspect registered connectors, discoverable tools, active resource-scoped grants, pending single-use approvals, and security history.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshAll()}
          className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800"
          aria-label="Refresh capabilities and permissions"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh
        </button>
      </div>

      {/* Sub-navigation (inside existing Settings page — no 6th primary tab) */}
      <div className="flex flex-wrap gap-1.5 border-b border-zinc-200 dark:border-zinc-800 pb-3" role="tablist" aria-label="Execution control sections">
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors ${
                active
                  ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                  : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
              {typeof tab.badge === 'number' && (
                <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono-tabular ${active ? 'bg-white/20 dark:bg-black/20' : 'bg-white dark:bg-zinc-900'}`}>
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {statusMessage && (
        <div className="text-xs px-3 py-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-200">
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="text-xs px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-800 dark:text-red-200">
          {errorMessage}
        </div>
      )}

      {loading ? (
        <div className="text-xs text-zinc-500 py-4">Loading local execution registry…</div>
      ) : (
        <div className="space-y-3">
          {/* 0. Universal Connection Center (Account, AI Hosts, 3-Layer Security) */}
          {activeTab === 'connections' && (
            <UniversalConnectionCenter onOpenLocalCompanion={() => setActiveTab('services')} />
          )}

          {/* 1. Connected Services */}
          {activeTab === 'services' && (
            <div className="space-y-2">
              {connectors.length === 0 ? (
                <div className="text-xs text-zinc-500 italic">No connectors registered.</div>
              ) : (
                connectors.map((c) => {
                  const isConnected = c.status === ConnectorStatus.Connected;
                  return (
                    <div
                      key={c.connectorId}
                      className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold">{c.name}</span>
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                              isConnected
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                            }`}
                          >
                            {c.status}
                          </span>
                          <span className="px-2 py-0.5 rounded text-[10px] bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                            Auth: {c.authenticationStatus}
                          </span>
                        </div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          {c.capabilityIds.length} registered capabilities • Environment: <code className="font-mono-tabular">{c.executionEnvironment}</code>
                        </div>
                        {c.limitations.length > 0 && (
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                            {c.limitations[0]}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleToggleConnector(c)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium border shrink-0 ${
                          isConnected
                            ? 'border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40'
                            : 'border-emerald-300 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                        }`}
                      >
                        {isConnected ? 'Disconnect' : 'Connect'}
                      </button>
                    </div>
                  );
                })
              )}

              {/* Pending MCP Connection Requests (Metadata-Only — Zero Credentials Over MCP) */}
              {connectionRequests.length > 0 && (
                <div className="p-3.5 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20 space-y-2">
                  <div className="text-xs font-semibold">Pending External Connection Requests</div>
                  {connectionRequests.map((req) => (
                    <div key={req.requestId} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span>
                        Client <code className="font-mono-tabular">{req.clientId}</code> requested{' '}
                        <code className="font-mono-tabular">{req.connectorId}</code>: {req.reason}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          dismissPendingConnectionRequest(req.requestId);
                          void refreshAll();
                        }}
                        className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 text-[10px]"
                      >
                        Dismiss
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* RAM-Only Session Token Controls (GitHub & Cloudflare) */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2">
                <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-2">
                  <div className="text-xs font-semibold">GitHub Session Token (RAM-Only)</div>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Never saved to localStorage or IndexedDB. Clears automatically on disconnect or page reload.
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      autoComplete="off"
                      value={githubTokenInput}
                      onChange={(e) => setGithubTokenInput(e.target.value)}
                      placeholder="Fine-grained PAT (ghp_...)"
                      aria-label="GitHub RAM-only token"
                      className="flex-1 min-w-0 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        void handleConnectRamToken(GITHUB_CONNECTOR_ID, githubTokenInput, () =>
                          setGithubTokenInput('')
                        )
                      }
                      className="px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium shrink-0"
                    >
                      Connect
                    </button>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-2">
                  <div className="text-xs font-semibold">Cloudflare API Token (RAM-Only)</div>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Read-only D1 &amp; metadata inspection. Production deploys remain draft-only.
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      autoComplete="off"
                      value={cloudflareTokenInput}
                      onChange={(e) => setCloudflareTokenInput(e.target.value)}
                      placeholder="Scoped Cloudflare API token"
                      aria-label="Cloudflare RAM-only token"
                      className="flex-1 min-w-0 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        void handleConnectRamToken(CLOUDFLARE_CONNECTOR_ID, cloudflareTokenInput, () =>
                          setCloudflareTokenInput('')
                        )
                      }
                      className="px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium shrink-0"
                    >
                      Connect
                    </button>
                  </div>
                </div>
              </div>

              {/* OpenAPI 3.x JSON Importer */}
              <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-2">
                <div className="text-xs font-semibold">Import OpenAPI 3.x REST Spec (JSON)</div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  HTTPS-only, local <code>#/</code> refs only, conservative risk classification. Credentials remain RAM-only.
                </p>
                <textarea
                  value={openApiJsonInput}
                  onChange={(e) => setOpenApiJsonInput(e.target.value)}
                  rows={3}
                  placeholder='{"openapi":"3.0.3","info":{"title":"My API","version":"1.0"},"servers":[{"url":"https://api.example.com"}],"paths":{...}}'
                  aria-label="OpenAPI 3.x JSON specification"
                  className="w-full px-2.5 py-1.5 text-xs font-mono-tabular rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                />
                <div className="flex flex-wrap gap-2 items-center">
                  <select
                    value={openApiAuthType}
                    onChange={(e) => setOpenApiAuthType(e.target.value as 'none' | 'bearer' | 'apiKeyHeader')}
                    aria-label="OpenAPI authentication mode"
                    className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                  >
                    <option value="none">No Auth</option>
                    <option value="bearer">Bearer Token (RAM)</option>
                    <option value="apiKeyHeader">API Key Header (RAM)</option>
                  </select>
                  {openApiAuthType === 'apiKeyHeader' && (
                    <input
                      type="text"
                      value={openApiHeaderName}
                      onChange={(e) => setOpenApiHeaderName(e.target.value)}
                      placeholder="Header name"
                      aria-label="API key header name"
                      className="w-32 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                    />
                  )}
                  {openApiAuthType !== 'none' && (
                    <input
                      type="password"
                      autoComplete="off"
                      value={openApiSecretInput}
                      onChange={(e) => setOpenApiSecretInput(e.target.value)}
                      placeholder="RAM-only secret"
                      aria-label="OpenAPI RAM-only secret"
                      className="flex-1 min-w-[140px] px-2.5 py-1.5 text-xs rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => void handleImportOpenApi()}
                    className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    Import OpenAPI Spec
                  </button>
                </div>
              </div>

              {/* Local User-Selected Files */}
              <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold">Local File Processing (Zero Uploads)</div>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      Only files you select here are visible to local file capabilities (TXT, MD, CSV, JSON, HTML, XML, DOCX, XLSX, basic PDF).
                    </p>
                  </div>
                  <label className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800">
                    Select File
                    <input
                      type="file"
                      accept=".txt,.md,.csv,.json,.html,.xml,.docx,.xlsx,.pdf"
                      onChange={(e) => void handleLocalFilePick(e)}
                      className="sr-only"
                    />
                  </label>
                </div>
                {selectedFiles.length > 0 && (
                  <div className="space-y-1">
                    {selectedFiles.map((f) => (
                      <div key={f.fileId} className="flex flex-wrap items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded bg-zinc-50 dark:bg-zinc-800/60">
                        <span className="truncate">
                          <strong>{f.safeName}</strong> • {f.kind.toUpperCase()} • Stage:{' '}
                          <code className="font-mono-tabular">{f.stage}</code> • SHA-256:{' '}
                          <code className="font-mono-tabular">{f.sha256.slice(0, 10)}…</code>
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            removeSelectedLocalFile(f.fileId);
                            void refreshAll();
                          }}
                          className="text-red-600 dark:text-red-400 hover:underline shrink-0"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Optional Local Execution Companion Control Panel */}
              <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                    <span>Local Execution Companion</span>
                    <span className="px-2 py-0.5 rounded text-[10px] bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                      {BROWSER_AUTOMATION_STATUS}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                        companionHealth?.running
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'
                      }`}
                    >
                      {companionHealth?.running ? 'Running' : 'Stopped / Offline'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                        defaultBrowserCompanionClient.isPaired()
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                      }`}
                    >
                      {defaultBrowserCompanionClient.isPaired() ? 'Paired' : 'Unpaired'}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCheckCompanionStatus()}
                      className="px-2.5 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
                    >
                      Check Status
                    </button>
                    {defaultBrowserCompanionClient.isPaired() && (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleDisconnectCompanion(false)}
                          className="px-2.5 py-1 rounded-lg border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-medium"
                        >
                          Disconnect
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDisconnectCompanion(true)}
                          className="px-2.5 py-1 rounded-lg border border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 text-[11px] font-medium"
                        >
                          Stop Companion
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  {BROWSER_PWA_LIMITATIONS[0]} {BROWSER_PWA_LIMITATIONS[1]} Start manually with{' '}
                  <code className="font-mono-tabular">npx tsx companion/src/index.ts</code>.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={companionPortInput}
                    onChange={(e) => setCompanionPortInput(e.target.value)}
                    placeholder="Port (47821)"
                    aria-label="Companion loopback port"
                    className="px-2.5 py-1.5 text-xs font-mono-tabular rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                  />
                  <input
                    type="text"
                    autoComplete="off"
                    value={companionChallengeInput}
                    onChange={(e) => setCompanionChallengeInput(e.target.value)}
                    placeholder="Challenge ID (pair_...)"
                    aria-label="Companion pairing challenge ID"
                    className="px-2.5 py-1.5 text-xs font-mono-tabular rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                  />
                  <div className="flex gap-2">
                    <input
                      type="password"
                      autoComplete="off"
                      value={companionTokenInput}
                      onChange={(e) => setCompanionTokenInput(e.target.value)}
                      placeholder="One-time pairing token"
                      aria-label="Companion one-time pairing token"
                      className="flex-1 min-w-0 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
                    />
                    <button
                      type="button"
                      onClick={() => void handlePairCompanion()}
                      className="px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium shrink-0"
                    >
                      Confirm Pair
                    </button>
                  </div>
                </div>

                {companionRequests.length > 0 && (
                  <div className="p-2.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20 space-y-1.5">
                    <div className="text-[11px] font-semibold">Pending External Companion Requests</div>
                    {companionRequests.map((req) => (
                      <div key={req.requestId} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span>
                          Client <code className="font-mono-tabular">{req.clientId}</code> requested{' '}
                          <strong>{req.kind}</strong>: {req.reason}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            defaultBrowserCompanionClient.dismissPendingRequest(req.requestId);
                            void refreshAll();
                          }}
                          className="px-2 py-0.5 rounded border border-zinc-300 dark:border-zinc-700 text-[10px]"
                        >
                          Dismiss
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {companionSessions.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold">Active Isolated Browser Sessions</div>
                    {companionSessions.map((sess) => (
                      <div
                        key={sess.sessionId}
                        className="flex flex-wrap items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded bg-zinc-50 dark:bg-zinc-800/60"
                      >
                        <span className="truncate">
                          <code className="font-mono-tabular">{sess.sessionId}</code> • {sess.permissionScope} • Origins:{' '}
                          {sess.allowedOrigins.join(', ')}
                          {sess.currentUrl && ` • Page: ${sess.currentUrl}`}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleRevokeCompanionSession(sess.sessionId)}
                          className="text-red-600 dark:text-red-400 hover:underline shrink-0"
                        >
                          Revoke Session
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {companionActions.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold">Recent Browser Activity &amp; Verification</div>
                    <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
                      {companionActions.slice(0, 8).map((act) => (
                        <div key={act.actionId} className="text-[10px] px-2 py-1 rounded bg-zinc-50 dark:bg-zinc-800/60 flex flex-wrap justify-between gap-1">
                          <span>
                            <strong>{act.actionType}</strong> • {act.outcome} • {act.origin ?? 'local'} — {act.verificationSummary}
                          </span>
                          <span className="text-zinc-400 font-mono-tabular">
                            {new Date(act.timestamp).toLocaleTimeString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 2. Capability Explorer */}
          {activeTab === 'capabilities' && (
            <div className="space-y-3">
              <input
                type="text"
                value={capSearch}
                onChange={(e) => setCapSearch(e.target.value)}
                placeholder="Filter capabilities by name, category, or tag…"
                aria-label="Filter capabilities"
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent"
              />
              <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                {filteredCaps.length === 0 ? (
                  <div className="text-xs text-zinc-500 italic">No matching capabilities found.</div>
                ) : (
                  filteredCaps.map((cap) => (
                    <div
                      key={cap.id}
                      className="p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold">{cap.name}</span>
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${AVAIL_BADGE_CLASSES[cap.availability]}`}>
                            {cap.availability}
                          </span>
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${RISK_BADGE_CLASSES[cap.riskLevel]}`}>
                            {cap.riskLevel} risk
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                            {cap.accessMode}
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{cap.description}</p>
                        <div className="text-[10px] text-zinc-500 dark:text-zinc-400 flex flex-wrap gap-x-3 gap-y-0.5">
                          <span>ID: <code className="font-mono-tabular">{cap.id}</code></span>
                          <span>Env: <code className="font-mono-tabular">{cap.executionEnvironment}</code></span>
                          <span>Required: <code className="font-mono-tabular">{cap.requiredPermission}</code></span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleToggleCapability(cap)}
                        className="px-2.5 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] font-medium shrink-0 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                      >
                        {cap.enabled ? 'Disable' : 'Enable'}
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* 3. Permission Center */}
          {activeTab === 'permissions' && (
            <div className="space-y-2">
              {grants.length === 0 ? (
                <div className="text-xs text-zinc-500 italic p-3 rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700">
                  No permission grants active. Default policy fails closed — external AI clients cannot access resources without an explicit grant.
                </div>
              ) : (
                grants.map((g) => {
                  const expired = g.expiresAt <= Date.now();
                  const revoked = g.revokedAt !== null;
                  return (
                    <div
                      key={g.grantId}
                      className="p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
                    >
                      <div className="space-y-0.5 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold">{g.capabilityId}</span>
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${RISK_BADGE_CLASSES[g.riskLevel]}`}>
                            {g.riskLevel}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 dark:bg-zinc-800">
                            {g.permissionLevel}
                          </span>
                          {(revoked || expired) && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300">
                              {revoked ? 'revoked' : 'expired'}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          Client: <code className="font-mono-tabular">{g.clientId}</code> • Scope: <code className="font-mono-tabular">{g.resourceScope}</code> • Actions: <code className="font-mono-tabular">{g.allowedActions.join(', ')}</code>
                        </div>
                        <div className="text-[10px] text-zinc-500 dark:text-zinc-400">
                          Expires: {new Date(g.expiresAt).toLocaleString()}
                          {g.maxUses !== null && ` • Uses: ${g.useCount}/${g.maxUses}`}
                        </div>
                      </div>
                      {!revoked && (
                        <button
                          type="button"
                          onClick={() => void handleRevokeGrant(g.grantId)}
                          className="px-2.5 py-1 rounded-lg border border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 text-[11px] font-medium shrink-0"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* 4. Approval Center */}
          {activeTab === 'approvals' && (
            <div className="space-y-2">
              {approvals.length === 0 ? (
                <div className="text-xs text-zinc-500 italic p-3 rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700">
                  No pending human approval requests. External AI clients cannot approve their own actions.
                </div>
              ) : (
                approvals.map((a) => (
                  <div
                    key={a.approvalId}
                    className="p-4 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-semibold">
                        Action requested by <code className="font-mono-tabular">{a.clientName}</code>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${RISK_BADGE_CLASSES[a.riskLevel]}`}>
                          {a.riskLevel.toUpperCase()} RISK
                        </span>
                        <span className="px-2 py-0.5 rounded text-[10px] bg-zinc-200 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200">
                          Single-use approval
                        </span>
                      </div>
                    </div>
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-zinc-700 dark:text-zinc-300">
                      <div><strong>Connector:</strong> <code className="font-mono-tabular">{a.connectorId}</code></div>
                      <div><strong>Operation:</strong> <code className="font-mono-tabular">{a.action}</code></div>
                      <div><strong>Target Resource:</strong> <code className="font-mono-tabular">{a.resource}</code></div>
                      <div><strong>Reversible:</strong> {a.reversible ? 'Yes (can be undone)' : 'No (may be irreversible)'}</div>
                      <div className="sm:col-span-2"><strong>Impact / Data Accessed:</strong> {a.consequences}</div>
                      <div className="sm:col-span-2 text-zinc-500 dark:text-zinc-400">
                        Expires: {new Date(a.expiresAt).toLocaleString()} • Hash: <code className="font-mono-tabular">{a.requestHash.slice(0, 16)}…</code>
                      </div>
                    </dl>
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => void handleApprovalDecision(a.approvalId, true)}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium flex items-center gap-1.5"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Approve Once
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleApprovalDecision(a.approvalId, false)}
                        className="px-3 py-1.5 rounded-lg border border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-medium flex items-center gap-1.5"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        Reject
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {/* 5. Security History */}
          {activeTab === 'history' && (
            <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1">
              {auditEvents.length === 0 ? (
                <div className="text-xs text-zinc-500 italic">No security audit events recorded yet.</div>
              ) : (
                auditEvents.map((evt) => (
                  <div
                    key={evt.eventId}
                    className="p-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-[11px] flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold">{evt.auditType}</span>
                      {' • '}
                      <code className="font-mono-tabular text-zinc-600 dark:text-zinc-300">{evt.decision}</code>
                      {evt.capabilityId && (
                        <span className="text-zinc-500 dark:text-zinc-400"> ({evt.capabilityId})</span>
                      )}
                      <div className="text-[10px] text-zinc-500 dark:text-zinc-400">
                        Client: {evt.clientId} • Policy: {evt.policyVersion}
                      </div>
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono-tabular shrink-0">
                      {new Date(evt.timestamp).toLocaleTimeString()}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
