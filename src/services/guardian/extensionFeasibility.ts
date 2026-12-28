export interface BrowserExtensionFeasibilityReport {
  status: 'investigated_not_built';
  pwaIndependence: string;
  reliablyMeasurable: string[];
  inaccessibleData: string[];
  browserPermissions: {
    minimumRequired: string[];
    explicitlyForbidden: string[];
  };
  privacyImplications: string[];
  compatibilityLimitations: string[];
  recommendation: string;
}

export const BROWSER_EXTENSION_FEASIBILITY: BrowserExtensionFeasibilityReport = {
  status: 'investigated_not_built',
  pwaIndependence:
    'Novel Agent PWA works 100% independently without installing any browser extension. Extension support is optional and intentionally unbuilt until owner approval.',
  reliablyMeasurable: [
    'Visible message text rendered in the active conversation DOM after explicit user action.',
    'Approximate client-side character, word, and estimated token count labelled strictly as "Estimated".',
    'Active host URL / domain identification (chatgpt.com, claude.ai, gemini.google.com) for selecting model capacity defaults.',
    'Manual user-triggered snapshot export to paste or transfer locally into Context Guardian.',
  ],
  inaccessibleData: [
    'Hidden system prompts, custom instructions metadata, and internal developer prompt tokens.',
    'Internal MCP tool definitions, JSON schemas, and hidden tool-call token overhead.',
    'Exact server-side KV cache truncation, sliding-window eviction, or silent compaction done by ChatGPT/Gemini/Claude servers.',
    'Private internal web app APIs, authentication cookies, or cross-tab DOM contents (strictly prohibited).',
  ],
  browserPermissions: {
    minimumRequired: [
      'activeTab (triggers only on explicit user click)',
      'scripting (reads visible message containers solely on the active tab after click)',
      'optional host_permissions (chatgpt.com, claude.ai, gemini.google.com) granted opt-in only',
    ],
    explicitlyForbidden: [
      '<all_urls> broad host access',
      'cookies or webRequest network interception',
      'background autonomous scraping without user gesture',
    ],
  },
  privacyImplications: [
    'Visible conversation DOM often contains private code, emails, or accidentally pasted tokens — secret redaction must run locally in RAM before exporting.',
    'Never auto-upload captured chat text to Cloudflare Workers, D1, or third-party servers.',
    'Store transient estimates in memory only; transfer to Novel Agent PWA strictly via user-initiated copy or explicit loopback handoff.',
  ],
  compatibilityLimitations: [
    'ChatGPT, Claude, and Gemini web DOM selectors change frequently without notice, breaking brittle scrapers.',
    'Mobile browsers (Chrome Android, Safari iOS) generally do not support desktop Chrome MV3 extensions.',
    'Cross-origin iframe and CSP restrictions block any direct script injection from the Novel Agent PWA itself.',
  ],
  recommendation:
    'Keep the standalone PWA 100% independent. Use host-reported usage metadata for API providers (Gemini/Claude/OpenAI/OpenRouter), and mark browser sessions as "Unknown" or "Estimated (from user-pasted transcript)" until a narrow opt-in MV3 activeTab helper is separately approved.',
};
