import { describe, expect, it } from 'vitest';
import {
  AI_HOST_COMPATIBILITY_REGISTRY,
  generateHostSetupGuide,
} from '../services/mcp/aiHostRegistry';

describe('Phase 5.2 — AI Host Compatibility Registry & Secret-Free Setup Generator', () => {
  it('marks zero hosts as liveVerified until an actual live connection succeeds', () => {
    expect(AI_HOST_COMPATIBILITY_REGISTRY.length).toBeGreaterThanOrEqual(6);
    for (const host of AI_HOST_COMPATIBILITY_REGISTRY) {
      expect(host.liveVerified).toBe(false);
    }
  });

  it('distinguishes consumer Gemini app from Gemini CLI / Antigravity / API routes honestly', () => {
    const consumer = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'gemini_consumer');
    const cliApi = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'gemini_cli_api');
    expect(consumer?.supported).toBe(false);
    expect(consumer?.transport).toBe('unsupported_direct');
    expect(cliApi?.supported).toBe(true);

    const consumerGuide = generateHostSetupGuide('gemini_consumer', 'https://worker.example.com');
    expect(consumerGuide.endpoint).toBeNull();
    expect(consumerGuide.configSnippet).toBeNull();
  });

  it('never fabricates endpoints and never embeds secrets in copyable setup snippets', () => {
    const unconfigured = generateHostSetupGuide('chatgpt', '');
    expect(unconfigured.endpoint).toBeNull();
    expect(unconfigured.configSnippet).toBeNull();

    const httpRejected = generateHostSetupGuide('chatgpt', 'http://insecure.example.com');
    expect(httpRejected.endpoint).toBeNull();
    expect(httpRejected.configSnippet).toBeNull();

    const configured = generateHostSetupGuide('chatgpt', 'https://my-worker.workers.dev/');
    expect(configured.endpoint).toBe('https://my-worker.workers.dev/v2/mcp');
    expect(configured.configSnippet).toContain('https://my-worker.workers.dev/v2/mcp');
    expect(configured.configSnippet).not.toMatch(/nvc_at_|nvc_rt_|Bearer|apiKey|password|secret/i);
  });
});
