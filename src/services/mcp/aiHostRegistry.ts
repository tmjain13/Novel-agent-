export type AiHostId =
  | 'chatgpt'
  | 'claude'
  | 'gemini_consumer'
  | 'gemini_cli_api'
  | 'cursor'
  | 'vscode'
  | 'claude_code';

export interface AiHostCompatibilityProfile {
  id: AiHostId;
  name: string;
  transport: 'streamable_http' | 'stdio_or_http' | 'unsupported_direct';
  oauthSupport: 'oauth_2_1_pkce' | 'local_token_or_oauth' | 'not_applicable';
  remoteSupport: boolean;
  localSupport: boolean;
  toolDiscovery: boolean;
  toolExecution: boolean;
  sessionBehavior: string;
  supported: boolean;
  implemented: boolean;
  locallyTested: boolean;
  /** Strictly false until an actual live connection test succeeds on that host. */
  liveVerified: boolean;
  planEligibility: string;
  authNotes: string;
  limitations: string[];
}

export const AI_HOST_COMPATIBILITY_REGISTRY: readonly AiHostCompatibilityProfile[] = [
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    transport: 'streamable_http',
    oauthSupport: 'oauth_2_1_pkce',
    remoteSupport: true,
    localSupport: false,
    toolDiscovery: true,
    toolExecution: true,
    sessionBehavior: 'Remote HTTPS MCP with OAuth 2.1 + PKCE S256 (stateless JSON-RPC or session header).',
    supported: true,
    implemented: true,
    locallyTested: true,
    liveVerified: false,
    planEligibility: 'Requires a ChatGPT plan/workspace that enables custom remote MCP apps / developer mode.',
    authNotes: 'Uses RFC 8414/9728 metadata, DCR (/v2/oauth/register), and PKCE S256. Client ID Metadata Document (CIMD) is not currently enabled (client_id_metadata_document_supported: false).',
    limitations: [
      'Requires deployed public HTTPS endpoint (not reachable on localhost).',
      'Live connection has NOT been verified yet — pending explicit Worker deployment approval.',
      'Remote writes remain disabled (ENABLE_REMOTE_WRITES=false).',
    ],
  },
  {
    id: 'claude',
    name: 'Claude (Web / Desktop)',
    transport: 'streamable_http',
    oauthSupport: 'oauth_2_1_pkce',
    remoteSupport: true,
    localSupport: true,
    toolDiscovery: true,
    toolExecution: true,
    sessionBehavior: 'Remote Integrations via Streamable HTTP + OAuth 2.1, or local MCP bridge.',
    supported: true,
    implemented: true,
    locallyTested: true,
    liveVerified: false,
    planEligibility: 'Requires Claude plan supporting custom remote MCP integrations.',
    authNotes: 'May register dynamically via /v2/oauth/register; verify client_id handling independently from ChatGPT.',
    limitations: [
      'Not live-verified yet in a real Claude account.',
      'ChatGPT OAuth behavior does not automatically guarantee Claude compatibility.',
    ],
  },
  {
    id: 'gemini_consumer',
    name: 'Gemini (Consumer App)',
    transport: 'unsupported_direct',
    oauthSupport: 'not_applicable',
    remoteSupport: false,
    localSupport: false,
    toolDiscovery: false,
    toolExecution: false,
    sessionBehavior: 'Direct arbitrary custom remote MCP servers are not assumed supported in the consumer app.',
    supported: false,
    implemented: false,
    locallyTested: false,
    liveVerified: false,
    planEligibility: 'Not available via arbitrary custom MCP URL in standard consumer Gemini chat.',
    authNotes: 'Use Gemini CLI / Antigravity / Gemini API-based custom MCP host instead.',
    limitations: [
      'No direct custom MCP server connection claimed for consumer Gemini app.',
      'Use the verified Gemini CLI / API route below instead.',
    ],
  },
  {
    id: 'gemini_cli_api',
    name: 'Gemini CLI / Antigravity / API Host',
    transport: 'stdio_or_http',
    oauthSupport: 'local_token_or_oauth',
    remoteSupport: true,
    localSupport: true,
    toolDiscovery: true,
    toolExecution: true,
    sessionBehavior: 'Connects to remote /v2/mcp via OAuth 2.1 or local MCP bridge with user-supplied credentials.',
    supported: true,
    implemented: true,
    locallyTested: false,
    liveVerified: false,
    planEligibility: 'Requires user-installed Gemini CLI, Antigravity, or custom MCP host (no mandatory paid API added by Novel Agent).',
    authNotes: 'Zero mandatory Gemini API billing introduced by Novel Agent.',
    limitations: ['Not live-verified in this container.'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    transport: 'stdio_or_http',
    oauthSupport: 'local_token_or_oauth',
    remoteSupport: true,
    localSupport: true,
    toolDiscovery: true,
    toolExecution: true,
    sessionBehavior: 'Streamable HTTP MCP server entry with OAuth or short-lived local session token.',
    supported: true,
    implemented: true,
    locallyTested: false,
    liveVerified: false,
    planEligibility: 'Cursor desktop IDE with MCP support enabled.',
    authNotes: 'Never paste raw secrets or refresh tokens into shared repo config files.',
    limitations: ['Not live-verified in this container.'],
  },
  {
    id: 'vscode',
    name: 'VS Code',
    transport: 'stdio_or_http',
    oauthSupport: 'local_token_or_oauth',
    remoteSupport: true,
    localSupport: true,
    toolDiscovery: true,
    toolExecution: true,
    sessionBehavior: 'VS Code MCP client supporting Streamable HTTP + OAuth 2.1.',
    supported: true,
    implemented: true,
    locallyTested: false,
    liveVerified: false,
    planEligibility: 'VS Code with MCP client support.',
    authNotes: 'OAuth tokens are requested interactively during connection.',
    limitations: ['Not live-verified in this container.'],
  },
  {
    id: 'claude_code',
    name: 'Claude Code',
    transport: 'stdio_or_http',
    oauthSupport: 'local_token_or_oauth',
    remoteSupport: true,
    localSupport: true,
    toolDiscovery: true,
    toolExecution: true,
    sessionBehavior: 'Supports remote HTTP MCP servers with OAuth 2.1.',
    supported: true,
    implemented: true,
    locallyTested: false,
    liveVerified: false,
    planEligibility: 'User-installed Claude Code CLI.',
    authNotes: 'Authorize interactively via OAuth consent screen; zero hardcoded secrets.',
    limitations: ['Not live-verified in this container.'],
  },
] as const;

export interface HostSetupGuide {
  hostId: AiHostId;
  hostName: string;
  directMcpSupport: boolean;
  endpoint: string | null;
  transport: string;
  authMethod: string;
  recommendedScopes: string[];
  steps: string[];
  verificationSteps: string[];
  troubleshooting: string[];
  liveVerified: boolean;
  configSnippet: string | null;
}

/**
 * Generates honest host-specific setup instructions using ONLY the user's configured endpoint.
 * Never fabricates fake URLs and never embeds secrets/tokens in copyable config snippets.
 */
export function generateHostSetupGuide(hostId: AiHostId, configuredBaseOrigin?: string | null): HostSetupGuide {
  const profile = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === hostId);
  if (!profile) {
    throw new Error(`Unknown AI host "${hostId}".`);
  }
  const cleanOrigin = (configuredBaseOrigin ?? '').trim().replace(/\/+$/, '');
  const hasValidHttps = cleanOrigin.startsWith('https://');
  const endpoint = hasValidHttps ? `${cleanOrigin}/v2/mcp` : null;
  const recommendedScopes = ['profile:read', 'capabilities:discover', 'tasks:read'];

  if (!profile.supported) {
    return {
      hostId: profile.id,
      hostName: profile.name,
      directMcpSupport: false,
      endpoint: null,
      transport: 'unsupported_direct',
      authMethod: 'none',
      recommendedScopes: [],
      steps: [
        'Direct custom remote MCP connection is not assumed supported in the consumer Gemini app.',
        'Use Gemini CLI, Antigravity, or a custom MCP-compatible host instead.',
      ],
      verificationSteps: [
        'No custom MCP URL verification applies because consumer Gemini does not support arbitrary custom MCP servers.',
      ],
      troubleshooting: profile.limitations,
      liveVerified: false,
      configSnippet: null,
    };
  }

  const configSnippet = endpoint
    ? JSON.stringify(
        {
          mcpServers: {
            'novel-agent': {
              type: 'http',
              url: endpoint,
              auth: {
                type: 'oauth2',
                scopes: recommendedScopes,
              },
            },
          },
        },
        null,
        2
      )
    : null;

  return {
    hostId: profile.id,
    hostName: profile.name,
    directMcpSupport: true,
    endpoint,
    transport: profile.transport === 'streamable_http' ? 'Streamable HTTP (JSON-RPC 2.0)' : 'Streamable HTTP or Local Stdio Bridge',
    authMethod: profile.oauthSupport === 'oauth_2_1_pkce' ? 'OAuth 2.1 + PKCE S256' : 'OAuth 2.1 + PKCE S256 (or short-lived local token)',
    recommendedScopes,
    steps: [
      `1. Open ${profile.name} MCP / custom connector settings.`,
      endpoint
        ? `2. Add a custom remote MCP server pointing to: ${endpoint}`
        : '2. Deploy the Cloudflare Worker first (after explicit approval) to get your public HTTPS /v2/mcp endpoint.',
      '3. Select OAuth authentication (no API keys or secrets in config).',
      '4. Complete the Novel Agent consent screen and grant only needed read-only scopes first.',
      '5. Run novel.capabilities.list to confirm read-only tool discovery and user identity binding.',
      '6. Verify a revoked token fails cleanly before enabling any additional access.',
    ],
    verificationSteps: [
      'Confirm /.well-known/oauth-authorization-server returns HTTP 200 JSON (not HTML).',
      'Confirm novel.capabilities.list lists read-only capabilities with your authenticated identity.',
      'Confirm remote write actions remain rejected while ENABLE_REMOTE_WRITES=false.',
      'Revoke the test session token and confirm the next MCP call returns HTTP 401.',
    ],
    troubleshooting: [
      ...profile.limitations,
      'If OAuth discovery fails, confirm /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource, and /.well-known/oauth-protected-resource/v2/mcp return HTTP 200 over HTTPS.',
      'Keep ENABLE_REMOTE_WRITES="false" until out-of-band human approval flows are live-tested.',
    ],
    liveVerified: profile.liveVerified,
    configSnippet,
  };
}

export type HostLifecycleStage =
  | 'Unsupported'
  | 'Registered'
  | 'Configured'
  | 'Authenticated'
  | 'Connected'
  | 'Tested';

export interface HostLifecycleEvaluation {
  hostId: AiHostId;
  stage: HostLifecycleStage;
  badges: {
    registered: boolean;
    configured: boolean;
    authenticated: boolean;
    connected: boolean;
    tested: boolean;
  };
  reason: string;
}

/**
 * Strictly distinguishes Registered vs Configured vs Authenticated vs Connected vs Tested.
 * Never marks a host as Connected or Tested merely because it appears in the registry.
 */
export function evaluateAiHostLifecycle(
  profile: AiHostCompatibilityProfile,
  runtimeState?: {
    hasConfiguredOrigin?: boolean;
    authenticated?: boolean;
    connected?: boolean;
    liveTested?: boolean;
  }
): HostLifecycleEvaluation {
  if (!profile.supported) {
    return {
      hostId: profile.id,
      stage: 'Unsupported',
      badges: {
        registered: true,
        configured: false,
        authenticated: false,
        connected: false,
        tested: false,
      },
      reason: 'Direct custom MCP URL connection is not supported in this consumer app.',
    };
  }

  const configured = Boolean(runtimeState?.hasConfiguredOrigin);
  const authenticated = configured && Boolean(runtimeState?.authenticated);
  const connected = authenticated && Boolean(runtimeState?.connected);
  const tested = connected && (Boolean(runtimeState?.liveTested) || profile.liveVerified);

  let stage: HostLifecycleStage = 'Registered';
  let reason = 'Host profile exists in registry; configure a deployed HTTPS origin first.';
  if (tested) {
    stage = 'Tested';
    reason = 'Live end-to-end host interoperability verified.';
  } else if (connected) {
    stage = 'Connected';
    reason = 'Active MCP session connected; live tool verification pending.';
  } else if (authenticated) {
    stage = 'Authenticated';
    reason = 'OAuth token authorized; MCP handshake not yet confirmed.';
  } else if (configured) {
    stage = 'Configured';
    reason = 'HTTPS MCP endpoint configured; OAuth sign-in not yet completed.';
  }

  return {
    hostId: profile.id,
    stage,
    badges: {
      registered: true,
      configured,
      authenticated,
      connected,
      tested,
    },
    reason,
  };
}

