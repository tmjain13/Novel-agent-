import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ClipboardCopy,
  Key,
  Play,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  XCircle,
} from 'lucide-react';
import { AIProviderId } from '../../types';
import { StorageService } from '../../db/storage';
import { generateWithProvider, PROVIDER_CATALOG } from '../../services/ai/providerRegistry';
import { useOnlineStatus } from '../../hooks/usePWA';
import { copyTextSafely } from '../../utils/browserCapabilities';
import { GuardianMessageInput, HostReportedUsage } from '../../services/guardian/contextGuardian';
import { AgentAuditEventType, AgentAuditRecord, defaultAgentAuditLog } from '../../services/agent/agentAuditLog';
import {
  createHumanApprovalContext,
  defaultApprovalService,
  ExtendedApprovalRecord,
} from '../../services/agent/approvalService';
import { defaultCapabilityRegistry } from '../../services/agent/capabilityRegistry';
import { defaultConnectorRegistry } from '../../services/agent/connectorRegistry';
import { ensureBuiltInLocalConnectorReady } from '../../services/agent/connectorSdk';
import { RiskLevel } from '../../services/agent/contracts';
import { ensurePhase4ConnectorsRegistered } from '../../services/connectors/phase4Registry';
import { listSelectedLocalFiles } from '../../services/connectors/files/fileConnector';

export type ExecutionStage = 'Idle' | 'Planning' | 'Connecting' | 'Executing' | 'Verifying' | 'Completed' | 'Failed';

export interface AssistantChatMessage extends GuardianMessageInput {
  id: string;
  providerId?: AIProviderId | 'local-execution' | 'manual';
  model?: string;
}

interface AssistantChatViewProps {
  messages: AssistantChatMessage[];
  onMessagesChange: (messages: AssistantChatMessage[]) => void;
  onTelemetryUpdate: (telemetry: {
    modelId: string;
    hostId: string;
    reportedUsage: HostReportedUsage | null;
  }) => void;
  onOpenAIConnections: () => void;
  onOpenPermissions: () => void;
  onOpenContextGuardian: () => void;
}

const LOCAL_USER_ID = 'local_user';

const EXECUTION_STEPS: ExecutionStage[] = ['Planning', 'Connecting', 'Executing', 'Verifying', 'Completed'];

export const AssistantChatView: React.FC<AssistantChatViewProps> = ({
  messages,
  onMessagesChange,
  onTelemetryUpdate,
  onOpenAIConnections,
  onOpenPermissions,
  onOpenContextGuardian,
}) => {
  const isOnline = useOnlineStatus();
  const [prompt, setPrompt] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [manualPromptBox, setManualPromptBox] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Live execution pipeline state (backed by real registries & approval/audit services)
  const [stage, setStage] = useState<ExecutionStage>('Idle');
  const [activeTaskLabel, setActiveTaskLabel] = useState<string>('No active execution');
  const [finalReport, setFinalReport] = useState<string | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<ExtendedApprovalRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<AgentAuditRecord[]>([]);
  const [loadingExec, setLoadingExec] = useState<boolean>(true);

  const abortRef = useRef<AbortController | null>(null);

  const globalAI = StorageService.getGlobalAIState();
  const resolvedProviderId: AIProviderId = globalAI.defaultProviderId || 'gemini';
  const resolvedModel: string =
    globalAI.providers[resolvedProviderId]?.defaultModel ||
    PROVIDER_CATALOG[resolvedProviderId].defaultModel;
  const providerMeta = PROVIDER_CATALOG[resolvedProviderId];
  const sessionKey = StorageService.getProviderApiKey(resolvedProviderId);
  const canCallLiveAI =
    (isOnline || resolvedProviderId === 'ollama') &&
    (!providerMeta.requiresKey || Boolean(sessionKey)) &&
    Boolean(resolvedModel.trim());

  const refreshExecutionState = async () => {
    try {
      await ensureBuiltInLocalConnectorReady();
      await ensurePhase4ConnectorsRegistered(defaultConnectorRegistry, LOCAL_USER_ID);
      const [approvals, logs] = await Promise.all([
        defaultApprovalService.getPendingApprovals({ userId: LOCAL_USER_ID }),
        defaultAgentAuditLog.list({ userId: LOCAL_USER_ID, limit: 12 }),
      ]);
      setPendingApprovals(approvals);
      setAuditLogs(logs);
    } catch {
      // Keep UI functional even if IndexedDB is restricted in private browsing
    } finally {
      setLoadingExec(false);
    }
  };

  useEffect(() => {
    void refreshExecutionState();
  }, []);

  const appendMessage = (msg: AssistantChatMessage, current = messages): AssistantChatMessage[] => {
    const next = [...current, msg];
    onMessagesChange(next);
    return next;
  };

  const handleSendPrompt = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || isStreaming) return;
    setErrorMsg(null);
    setPrompt('');

    const userMsg: AssistantChatMessage = {
      id: `msg_${Date.now()}_u`,
      role: 'user',
      content: trimmed,
      timestamp: Date.now(),
    };
    const afterUser = appendMessage(userMsg);

    if (!canCallLiveAI) {
      const connectors = defaultConnectorRegistry.listConnectors();
      const connectedNames = connectors
        .filter((c) => c.status === 'connected')
        .map((c) => c.name);
      const manualPrompt = [
        `[NOVEL AGENT EXECUTION BRIEF]`,
        `Instruction: ${trimmed}`,
        `Connected Local Services: ${connectedNames.length > 0 ? connectedNames.join(', ') : 'Built-in Local Workspace Only'}`,
        `Security Rule: Remote writes disabled; sensitive mutations require single-use human approval.`,
      ].join('\n');
      setManualPromptBox(manualPrompt);
      appendMessage(
        {
          id: `msg_${Date.now()}_m`,
          role: 'assistant',
          providerId: 'manual',
          content:
            'No live BYOK API key is active in RAM. Prepared a zero-cost execution brief below so you can copy it to ChatGPT, Gemini, or Claude, or run a local service check on the right.',
          timestamp: Date.now(),
        },
        afterUser
      );
      onTelemetryUpdate({
        modelId: resolvedModel,
        hostId: 'chatgpt',
        reportedUsage: null,
      });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsStreaming(true);
    setStreamText('');
    setStage('Executing');
    setActiveTaskLabel(`Running ${providerMeta.shortName} · ${resolvedModel}`);

    try {
      const res = await generateWithProvider({
        providerId: resolvedProviderId,
        apiKey: sessionKey,
        baseUrl: globalAI.providers[resolvedProviderId]?.baseUrl,
        model: resolvedModel,
        systemPrompt:
          'You are Novel Agent, a concise AI connector and execution assistant. Plan clearly, verify facts honestly, and never fabricate file paths, commits, or test passes.',
        userPrompt: trimmed,
        temperature: globalAI.temperature ?? 0.4,
        signal: controller.signal,
        onToken: (partial) => setStreamText(partial),
        usageContext: { task: 'planner' },
      });

      appendMessage(
        {
          id: `msg_${Date.now()}_a`,
          role: 'assistant',
          providerId: resolvedProviderId,
          model: resolvedModel,
          content: res.text,
          timestamp: Date.now(),
        },
        afterUser
      );

      onTelemetryUpdate({
        modelId: resolvedModel,
        hostId: resolvedProviderId === 'gemini' ? 'gemini_cli_api' : resolvedProviderId === 'anthropic' ? 'claude' : 'chatgpt',
        reportedUsage: res.usage
          ? {
              inputTokens: res.usage.inputTokens,
              outputTokens: res.usage.outputTokens,
              totalTokens: res.usage.totalTokens,
              reportedBy: `${providerMeta.shortName} API`,
            }
          : null,
      });
      setStage('Completed');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'AI request failed.');
      setStage('Failed');
    } finally {
      setIsStreaming(false);
      setStreamText('');
      abortRef.current = null;
    }
  };

  const runReadOnlyDiscoveryExecution = async () => {
    setErrorMsg(null);
    setFinalReport(null);
    setActiveTaskLabel('Discover Connected Services & Capabilities');
    try {
      setStage('Planning');
      await ensureBuiltInLocalConnectorReady();
      setStage('Connecting');
      await ensurePhase4ConnectorsRegistered(defaultConnectorRegistry, LOCAL_USER_ID);
      setStage('Executing');
      const connectors = defaultConnectorRegistry.listConnectors();
      const caps = defaultCapabilityRegistry.listCapabilities();
      const localFiles = listSelectedLocalFiles();

      setStage('Verifying');
      await defaultAgentAuditLog.record({
        auditType: AgentAuditEventType.CapabilityExecuted,
        userId: LOCAL_USER_ID,
        clientId: 'standalone_assistant_ui',
        connectorId: 'registry',
        capabilityId: 'capabilities.discover',
        decision: 'verified',
        metadata: {
          connectors: connectors.length,
          capabilities: caps.length,
          localFiles: localFiles.length,
        },
      });

      const report = [
        `Connectors Registered: ${connectors.length} (${connectors.filter((c) => c.status === 'connected').length} connected)`,
        `Capabilities Discovered: ${caps.length} (${caps.filter((c) => c.enabled).length} enabled)`,
        `Authorized Local Files: ${localFiles.length}`,
        `Remote Writes Policy: Disabled by default (ENABLE_REMOTE_WRITES=false)`,
      ].join('\n');

      setFinalReport(report);
      setStage('Completed');
      appendMessage({
        id: `msg_${Date.now()}_exec`,
        role: 'assistant',
        providerId: 'local-execution',
        content: `Verified Local Execution Report:\n${report}`,
        timestamp: Date.now(),
      });
      await refreshExecutionState();
    } catch (err) {
      setStage('Failed');
      setErrorMsg(err instanceof Error ? err.message : 'Local execution failed.');
    }
  };

  const queueSensitiveApprovalDemo = async () => {
    setErrorMsg(null);
    setActiveTaskLabel('Stage Sensitive Write Gate (Requires Human Confirmation)');
    setStage('Planning');
    try {
      const taskId = `task_${Date.now().toString(36)}`;
      await defaultApprovalService.createApprovalRequest({
        binding: {
          userId: LOCAL_USER_ID,
          clientId: 'standalone_assistant_ui',
          sessionId: null,
          taskId,
          stepId: 'step_write_preview',
          connectorId: 'github.rest',
          capabilityId: 'github.repo.update_file',
          action: 'update_file',
          resource: 'tmjain13/Novel-agent- (feature branch only)',
          input: { dryRun: true },
        },
        riskLevel: RiskLevel.High,
        reversible: true,
        consequences: 'Mutates a single branch file only after explicit human confirmation.',
        clientName: 'Novel Agent Assistant UI',
        reason: 'Sensitive write actions cannot auto-execute without explicit single-use approval.',
      });
      setStage('Connecting');
      setFinalReport('Paused at human approval gate. Approve once or reject in the Approvals card.');
      await refreshExecutionState();
    } catch (err) {
      setStage('Failed');
      setErrorMsg(err instanceof Error ? err.message : 'Could not create approval request.');
    }
  };

  const handleApprovalAction = async (approvalId: string, approve: boolean) => {
    setErrorMsg(null);
    try {
      const ctx = createHumanApprovalContext(LOCAL_USER_ID);
      if (approve) {
        await defaultApprovalService.acceptApproval(approvalId, ctx);
        setStage('Verifying');
        setFinalReport(`Single-use human proof recorded for ${approvalId}. No remote mutation executed.`);
        setStage('Completed');
      } else {
        await defaultApprovalService.rejectApproval(approvalId, ctx, 'Rejected in Assistant UI.');
        setFinalReport(`Approval ${approvalId} rejected cleanly.`);
        setStage('Failed');
      }
      await refreshExecutionState();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Approval action failed.');
    }
  };

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyTextSafely(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1600);
    }
  };

  const activeStageIndex =
    stage === 'Idle' ? -1 : stage === 'Failed' ? 2 : EXECUTION_STEPS.indexOf(stage);

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Main Assistant Conversation Column */}
      <section className="lg:col-span-7 flex flex-col border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 overflow-hidden min-h-[520px]">
        <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="font-display text-base sm:text-lg font-semibold">AI Execution Assistant</h1>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {canCallLiveAI
                ? `Connected: ${providerMeta.shortName} · ${resolvedModel} (RAM-only key)`
                : 'Manual / Local-First Mode · Zero paid AI key required'}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenAIConnections}
              className="min-h-[36px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              <Key className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              BYOK Key
            </button>
            <button
              type="button"
              onClick={onOpenContextGuardian}
              className="min-h-[36px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              Context Guardian
            </button>
          </div>
        </div>

        {/* Message List */}
        <div className="flex-1 p-4 space-y-3 overflow-y-auto max-h-[440px]">
          {messages.length === 0 ? (
            <div className="p-5 rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 space-y-3">
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                External AI thinks and directs. Novel Agent discovers, authorizes, executes, and verifies.
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                Send a prompt below (uses your RAM-only BYOK provider if connected, or generates a manual prompt brief offline), or trigger a local connector inspection on the execution panel.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void runReadOnlyDiscoveryExecution()}
                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Play className="w-3.5 h-3.5" /> Inspect Connected Services
                </button>
                <button
                  type="button"
                  onClick={() => void queueSensitiveApprovalDemo()}
                  className="min-h-[38px] px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
                >
                  <ShieldAlert className="w-3.5 h-3.5 text-amber-600" /> Test Sensitive Approval Gate
                </button>
              </div>
            </div>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                className={`p-3.5 rounded-xl border text-xs sm:text-sm space-y-1.5 ${
                  m.role === 'user'
                    ? 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800 ml-4 sm:ml-10'
                    : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 mr-2 sm:mr-6'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                  <span>
                    {m.role === 'user' ? 'You' : `Novel Agent${m.model ? ` · ${m.model}` : ''}`}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy(m.id, m.content)}
                    className="text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 flex items-center gap-1"
                  >
                    {copiedId === m.id ? <CheckCircle2 className="w-3 h-3 text-emerald-600" /> : <ClipboardCopy className="w-3 h-3" />}
                    {copiedId === m.id ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div className="whitespace-pre-wrap leading-relaxed text-zinc-800 dark:text-zinc-200">{m.content}</div>
              </div>
            ))
          )}

          {isStreaming && streamText && (
            <div className="p-3.5 rounded-xl border border-indigo-300 dark:border-indigo-800 bg-indigo-50/30 dark:bg-indigo-950/20 text-xs sm:text-sm whitespace-pre-wrap">
              {streamText}
            </div>
          )}

          {manualPromptBox && (
            <div className="p-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 space-y-2">
              <div className="flex items-center justify-between text-xs font-semibold">
                <span>Manual Execution Brief (Zero Cost)</span>
                <button
                  type="button"
                  onClick={() => void handleCopy('manual_brief', manualPromptBox)}
                  className="text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1"
                >
                  <ClipboardCopy className="w-3 h-3" /> Copy Prompt
                </button>
              </div>
              <pre className="text-[11px] whitespace-pre-wrap text-zinc-700 dark:text-zinc-300">{manualPromptBox}</pre>
            </div>
          )}

          {errorMsg && (
            <div className="p-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-xs text-red-800 dark:text-red-200">
              {errorMsg}
            </div>
          )}
        </div>

        {/* Prompt Composer */}
        <div className="p-3 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-950/60 space-y-2">
          <div className="flex gap-2">
            <textarea
              aria-label="Assistant task prompt"
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendPrompt();
                }
              }}
              placeholder="Ask Novel Agent to plan a task, inspect a service, or prepare an external AI brief..."
              className="flex-1 p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs sm:text-sm resize-none"
            />
            {isStreaming ? (
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                aria-label="Stop generation"
                className="min-h-[44px] px-4 rounded-lg bg-red-600 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0"
              >
                <Square className="w-3.5 h-3.5" /> Stop
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleSendPrompt()}
                disabled={!prompt.trim()}
                className="min-h-[44px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 disabled:opacity-40 text-xs font-semibold flex items-center gap-1.5 shrink-0 whitespace-nowrap"
              >
                <Send className="w-3.5 h-3.5" /> Send
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Right Column: Live Execution Status, Sensitive Approvals & Audit Logs */}
      <aside className="lg:col-span-5 space-y-4">
        {/* 4. Live Execution Status Pipeline */}
        <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Activity className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>Live Execution Status</span>
            </div>
            <span
              data-testid="execution-stage-label"
              className={`font-mono-tabular text-xs font-semibold ${
                stage === 'Completed'
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : stage === 'Failed'
                  ? 'text-red-700 dark:text-red-400'
                  : 'text-zinc-700 dark:text-zinc-300'
              }`}
            >
              {stage}
            </span>
          </div>

          <div className="text-xs text-zinc-500 dark:text-zinc-400 truncate">{activeTaskLabel}</div>

          <div className="grid grid-cols-5 gap-1.5 pt-1">
            {EXECUTION_STEPS.map((step, idx) => {
              const reached = activeStageIndex >= idx && stage !== 'Idle';
              const isFailed = stage === 'Failed' && idx === 2;
              return (
                <div
                  key={step}
                  className={`p-2 rounded-lg border text-center text-[11px] font-medium ${
                    isFailed
                      ? 'border-red-400 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300'
                      : reached
                      ? 'border-emerald-400 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                      : 'border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400'
                  }`}
                >
                  {isFailed ? 'Failed' : step}
                </div>
              );
            })}
          </div>

          {finalReport && (
            <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-1">
              <div className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">Verified Result Report</div>
              <pre className="text-[11px] whitespace-pre-wrap text-zinc-600 dark:text-zinc-400 font-mono-tabular">
                {finalReport}
              </pre>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void runReadOnlyDiscoveryExecution()}
              className="min-h-[38px] px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              Run Service Audit
            </button>
            <button
              type="button"
              onClick={onOpenPermissions}
              className="min-h-[38px] px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              Manage Permissions
            </button>
          </div>
        </section>

        {/* 5. Sensitive Operation Approvals */}
        <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <ShieldCheck className="w-4 h-4 text-amber-600" />
              <span>Pending Sensitive Approvals</span>
            </div>
            <span className="font-mono-tabular text-xs text-zinc-500">{pendingApprovals.length}</span>
          </div>

          {loadingExec ? (
            <div className="h-12 rounded-lg bg-zinc-100 dark:bg-zinc-800 animate-pulse" />
          ) : pendingApprovals.length === 0 ? (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              No sensitive operations awaiting approval. High-risk or mutating actions pause here before running.
            </p>
          ) : (
            <div className="space-y-2">
              {pendingApprovals.map((req) => (
                <div key={req.approvalId} className="p-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20 space-y-2">
                  <div className="text-xs font-semibold">
                    {req.capabilityId} · <span className="text-amber-700 dark:text-amber-300">{req.riskLevel} risk</span>
                  </div>
                  <div className="text-[11px] text-zinc-600 dark:text-zinc-300">
                    Target: {req.resource}
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void handleApprovalAction(req.approvalId, true)}
                      className="min-h-[36px] px-3 py-1 rounded-lg bg-emerald-700 text-white text-xs font-medium flex items-center gap-1"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> Approve Once
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleApprovalAction(req.approvalId, false)}
                      className="min-h-[36px] px-3 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <XCircle className="w-3.5 h-3.5" /> Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 6. Recent Execution & Security Audit Logs */}
        <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold">Execution &amp; Security Logs</span>
            <span className="font-mono-tabular text-xs text-zinc-500">{auditLogs.length}</span>
          </div>
          {auditLogs.length === 0 ? (
            <p className="text-xs text-zinc-500">No audit records yet in this browser session.</p>
          ) : (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800 max-h-48 overflow-y-auto">
              {auditLogs.slice(0, 6).map((log) => (
                <div key={log.eventId} className="py-2 text-xs flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium truncate">
                      {log.auditType} · {log.capabilityId || log.connectorId || 'system'}
                    </div>
                    <div className="text-[11px] text-zinc-500 truncate">Decision: {log.decision}</div>
                  </div>
                  <span className="font-mono-tabular text-[11px] text-zinc-400 shrink-0">
                    {new Date(log.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </aside>
    </div>
  );
};
