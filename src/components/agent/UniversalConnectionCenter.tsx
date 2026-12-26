import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Globe,
  KeyRound,
  Lock,
  LogOut,
  ShieldAlert,
  UserCheck,
} from 'lucide-react';
import { defaultAuthService } from '../../services/identity/authService';
import { defaultIdentityManager } from '../../services/identity/identityManager';
import { GoogleAccountAuthCard } from './GoogleAccountAuthCard';
import {
  AI_HOST_COMPATIBILITY_REGISTRY,
  AiHostId,
  generateHostSetupGuide,
} from '../../services/mcp/aiHostRegistry';

interface UniversalConnectionCenterProps {
  onOpenLocalCompanion?: () => void;
}

export const UniversalConnectionCenter: React.FC<UniversalConnectionCenterProps> = ({
  onOpenLocalCompanion,
}) => {
  const [section, setSection] = useState<'account' | 'hosts' | 'security'>('account');
  const [selectedHost, setSelectedHost] = useState<AiHostId>('chatgpt');
  const [workerOrigin, setWorkerOrigin] = useState<string>('');
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [, forceRefresh] = useState(0);

  const user = defaultIdentityManager.getCurrentUser();
  const providers = defaultIdentityManager.listProviders();
  const aiHostGrants = defaultIdentityManager.listLayerGrants('ai_host');
  const serviceGrants = defaultIdentityManager.listLayerGrants('service');

  const setupGuide = useMemo(
    () => generateHostSetupGuide(selectedHost, workerOrigin || null),
    [selectedHost, workerOrigin]
  );

  const handleCopySnippet = async () => {
    if (!setupGuide.configSnippet) return;
    try {
      await navigator.clipboard.writeText(setupGuide.configSnippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Universal Connection Center sections">
        {(
          [
            { id: 'account', label: 'Account & Identity', icon: <UserCheck className="w-3.5 h-3.5" /> },
            { id: 'hosts', label: 'AI Assistants (MCP)', icon: <Globe className="w-3.5 h-3.5" /> },
            { id: 'security', label: '3-Layer Security', icon: <Lock className="w-3.5 h-3.5" /> },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={section === tab.id}
            onClick={() => setSection(tab.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 border ${
              section === tab.id
                ? 'bg-emerald-600 text-white border-emerald-600'
                : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800'
            }`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {/* A. Account & Identity */}
      {section === 'account' && (
        <div className="space-y-3">
          <GoogleAccountAuthCard onIdentityChanged={() => forceRefresh((n) => n + 1)} />

          <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold flex items-center gap-2">
                  Current Identity: {user.displayName}
                  <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                    {user.isGuest ? 'Local Guest' : user.provider}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                  Internal ID: <code className="text-[10px]">{user.userId}</code> · Remote privileges:{' '}
                  {user.remotePrivilegesAllowed ? 'Authorized account' : 'Disabled in Guest Mode'}
                </p>
              </div>
              {!user.isGuest && (
                <button
                  type="button"
                  onClick={() => {
                    void defaultAuthService.logout().then(() => forceRefresh((n) => n + 1));
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  Sign Out
                </button>
              )}
            </div>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Novel Agent uses a Cloudflare-native, provider-independent identity model. Firebase and Supabase are not required. Google Drive BYOS stays completely separate from Sign-In.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {providers.map((p) => (
              <div key={p.id} className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{p.name}</span>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                      p.available
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {p.available ? (p.id === 'guest' ? 'Available Offline' : 'Configured') : 'Not Configured'}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{p.statusMessage}</p>
                {p.scopesRequestedOnSignIn.length > 0 && (
                  <p className="text-[10px] text-zinc-400">
                    Sign-in scopes only: {p.scopesRequestedOnSignIn.join(', ')}
                  </p>
                )}
                {p.id === 'guest' && (
                  <button
                    type="button"
                    onClick={async () => {
                      await defaultIdentityManager.enterGuestMode();
                      forceRefresh((n) => n + 1);
                    }}
                    className="mt-1 px-2.5 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    Use Local Guest Mode
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="p-3 rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 text-[11px] text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center justify-between gap-2">
            <span>Need browser automation on this computer? Start &amp; pair the optional loopback companion.</span>
            {onOpenLocalCompanion && (
              <button
                type="button"
                onClick={onOpenLocalCompanion}
                className="px-2.5 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
              >
                Open Local Execution
              </button>
            )}
          </div>
        </div>
      )}

      {/* B. AI Assistants & Host Setup Generator */}
      {section === 'hosts' && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {AI_HOST_COMPATIBILITY_REGISTRY.map((host) => (
              <button
                key={host.id}
                type="button"
                onClick={() => setSelectedHost(host.id)}
                className={`text-left p-3.5 rounded-xl border transition-colors space-y-1.5 ${
                  selectedHost === host.id
                    ? 'border-emerald-500 bg-emerald-50/40 dark:bg-emerald-950/20'
                    : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold">{host.name}</span>
                  <div className="flex items-center gap-1">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                        host.supported
                          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                          : 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'
                      }`}
                    >
                      {host.supported ? 'Protocol Ready' : 'Not Direct'}
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300">
                      {host.liveVerified ? 'Live Verified' : 'Not Live-Tested'}
                    </span>
                  </div>
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{host.planEligibility}</p>
              </button>
            ))}
          </div>

          <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold">Setup Assistant — {setupGuide.hostName}</div>
              <span className="text-[10px] text-zinc-500">Zero secrets included in config snippets</span>
            </div>

            <div className="space-y-1">
              <label htmlFor="worker-origin-input" className="text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
                Deployed Worker HTTPS Origin (optional — leave empty until deployed)
              </label>
              <input
                id="worker-origin-input"
                type="url"
                value={workerOrigin}
                onChange={(e) => setWorkerOrigin(e.target.value)}
                placeholder="https://your-novel-agent-worker.workers.dev"
                className="w-full px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-xs"
              />
            </div>

            <ol className="text-[11px] text-zinc-600 dark:text-zinc-300 space-y-1 list-decimal list-inside">
              {setupGuide.steps.map((s, idx) => (
                <li key={idx}>{s}</li>
              ))}
            </ol>

            {setupGuide.configSnippet && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-zinc-500">Config Snippet (Secret-Free)</span>
                  <button
                    type="button"
                    onClick={() => void handleCopySnippet()}
                    className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 text-[10px] flex items-center gap-1 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    {copiedSnippet ? <CheckCircle2 className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                    {copiedSnippet ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <pre className="p-2.5 rounded-lg bg-zinc-950 text-zinc-100 text-[10px] overflow-x-auto">
                  {setupGuide.configSnippet}
                </pre>
              </div>
            )}

            <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-800 dark:text-amber-300 space-y-1">
              <div className="font-semibold flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5" />
                Current Limitations &amp; Honesty Notes
              </div>
              <ul className="list-disc list-inside space-y-0.5">
                {setupGuide.troubleshooting.map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* C. 3-Layer Security Summary */}
      {section === 'security' && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-1">
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-emerald-600" />
                Layer 1: User Identity
              </div>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Who is using Novel Agent ({user.isGuest ? 'Local Guest' : user.provider}). Separate from AI hosts and cloud services.
              </p>
            </div>
            <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-1">
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-sky-600" />
                Layer 2: AI Host Grants
              </div>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Active grants: {aiHostGrants.filter((g) => g.revokedAt === null).length}. OAuth scopes never bypass the Permission Engine.
              </p>
            </div>
            <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-1">
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-amber-600" />
                Layer 3: Service Grants
              </div>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Active grants: {serviceGrants.filter((g) => g.revokedAt === null).length}. Google Drive BYOS, GitHub, and Cloudflare revoke independently.
              </p>
            </div>
          </div>

          <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-1.5 text-[11px] text-zinc-600 dark:text-zinc-300">
            <div className="font-semibold text-xs">Enforced Platform Safeguards</div>
            <ul className="list-disc list-inside space-y-0.5">
              <li>Remote writes remain hard-disabled (<code>ENABLE_REMOTE_WRITES=false</code>).</li>
              <li>OAuth 2.1 requires PKCE S256, exact redirect URIs, explicit consent, CSRF tokens, and audience binding.</li>
              <li>Refresh token rotation revokes entire token families on reuse detection.</li>
              <li>Raw access tokens, refresh tokens, and API keys stay in memory only and are never logged or written to localStorage.</li>
              <li>Local Execution Companion remains optional, user-started, and loopback-only (127.0.0.1).</li>
            </ul>
          </div>
        </div>
      )}
    </div>
  );
};
