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
  endpoint: string | null;
  transport: string;
  authMethod: string;
  recommendedScopes: string[];
  steps: string[];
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
      endpoint: null,
      transport: 'unsupported_direct',
      authMethod: 'none',
      recommendedScopes: [],
      steps: [
        'Direct custom remote MCP connection is not assumed supported in the consumer Gemini app.',
        'Use Gemini CLI, Antigravity, or a custom MCP-compatible host instead.',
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
    endpoint,
    transport: 'Streamable HTTP (JSON-RPC 2.0)',
    authMethod: 'OAuth 2.1 + PKCE S256',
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
    troubleshooting: [
      ...profile.limitations,
      'If OAuth discovery fails, confirm /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource, and /.well-known/oauth-protected-resource/v2/mcp return HTTP 200 over HTTPS.',
      'Keep ENABLE_REMOTE_WRITES="false" until out-of-band human approval flows are live-tested.',
    ],
    liveVerified: profile.liveVerified,
    configSnippet,
  };
}
