export interface A2AAgentCard {
  agentId: string;
  name: string;
  version: string;
  experimental: boolean;
  status: 'experimental-discovery-only';
  supportsTaskExecution: false;
  capabilities: string[];
  limitations: string[];
  endpoint: string;
  supportedProtocols: string[];
}

export const A2AAdapter = {
  getLocalAgentCard(origin = ''): A2AAgentCard {
    const base = origin ? origin.replace(/\/$/, '') : '';
    return {
      agentId: 'novel-agent-v1',
      name: 'Novel Agent Literary Agent',
      version: '1.0.0',
      experimental: true,
      status: 'experimental-discovery-only',
      supportsTaskExecution: false,
      capabilities: [
        'novel-authoring',
        'continuity-checking',
        'character-consistency',
        'timeline-conflict-resolution',
        'story-bible-management',
      ],
      limitations: [
        'Experimental discovery card only (/.well-known/agent.json).',
        'Full A2A peer-to-peer task lifecycle (tasks/send, tasks/get, push notifications, and mutual peer OAuth) is not yet implemented.',
        'For production tool execution, use the MCP Streamable HTTP endpoint (/mcp) with OAuth 2.1 PKCE.',
      ],
      endpoint: `${base}/mcp`,
      supportedProtocols: ['mcp-streamable-http', 'json-rpc-2.0'],
    };
  },

  negotiateCapability(peerCard: Pick<A2AAgentCard, 'supportedProtocols'>): {
    compatible: boolean;
    experimental: boolean;
    sharedProtocols: string[];
    note: string;
  } {
    const local = this.getLocalAgentCard();
    const sharedProtocols = local.supportedProtocols.filter((p) => peerCard.supportedProtocols.includes(p));
    return {
      compatible: sharedProtocols.length > 0,
      experimental: true,
      sharedProtocols,
      note: 'Experimental capability matching only; remote peer task execution requires MCP Streamable HTTP.',
    };
  },
};
