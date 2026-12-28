import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildUnifiedDiagnosticsReport,
  FAILURE_RECOVERY_GUIDES,
  getFailureRecoveryGuide,
  runReadOnlyAcceptanceSuite,
} from '../services/diagnostics/readinessDiagnostics';
import {
  AI_HOST_COMPATIBILITY_REGISTRY,
  generateHostSetupGuide,
} from '../services/mcp/aiHostRegistry';
import {
  clearCloudflareSessionToken,
  setCloudflareSessionToken,
} from '../services/connectors/cloudflare/cloudflareConnector';
import {
  clearGitHubSessionToken,
  setGitHubSessionToken,
} from '../services/connectors/github/githubConnector';
import {
  clearSelectedLocalFiles,
  registerSelectedLocalFile,
} from '../services/connectors/files/fileConnector';

describe('Milestone 6 — Readiness Diagnostics, Recovery & Host Guides', () => {
  afterEach(() => {
    clearGitHubSessionToken();
    clearCloudflareSessionToken();
    clearSelectedLocalFiles();
  });

  it('produces truthful 8-state diagnostics without faking Connected or Tested', () => {
    const report = buildUnifiedDiagnosticsReport({
      companionHealth: null,
      companionPaired: false,
      mcpOrigin: '',
    });

    const byId = Object.fromEntries(report.items.map((i) => [i.id, i]));
    expect(byId.companion.state).toBe('Unknown');
    expect(byId.pairing.state).toBe('Not Configured');
    expect(byId.browser.state).toBe('Unknown');
    expect(byId.github.state).toBe('Not Configured');
    expect(byId.cloudflare.state).toBe('Not Configured');
    expect(byId.mcp_endpoint.state).toBe('Not Configured');
    expect(byId.ai_hosts.explanation).toContain('Unsupported');
  });

  it('reports running-but-unpaired companion as Blocked and invalid non-HTTPS MCP origin as Blocked', () => {
    const report = buildUnifiedDiagnosticsReport({
      companionHealth: {
        installed: 'detected',
        running: true,
        paired: false,
        port: 47821,
        baseUrl: 'http://127.0.0.1:47821',
        browserLaunched: false,
        activeBrowserSessions: 0,
        activeTasks: 0,
        checkedAt: Date.now(),
        chromiumAvailable: true,
        platform: 'linux',
        message: 'Running unpaired',
      },
      companionPaired: false,
      mcpOrigin: 'http://insecure.example.com',
    });

    const byId = Object.fromEntries(report.items.map((i) => [i.id, i]));
    expect(byId.companion.state).toBe('Blocked');
    expect(byId.pairing.state).toBe('Blocked');
    expect(byId.browser.state).toBe('Connected');
    expect(byId.mcp_endpoint.state).toBe('Blocked');
  });

  it('accurately upgrades GitHub/Cloudflare states when RAM tokens are loaded & tested', () => {
    setGitHubSessionToken(['ghp', 't'.repeat(24)].join('_'));
    setCloudflareSessionToken(['cf', 't'.repeat(24)].join('_'));

    const authedReport = buildUnifiedDiagnosticsReport({
      githubTested: false,
      cloudflareTested: false,
    });
    expect(authedReport.items.find((i) => i.id === 'github')?.state).toBe('Authenticated');
    expect(authedReport.items.find((i) => i.id === 'cloudflare')?.state).toBe('Authenticated');

    const testedReport = buildUnifiedDiagnosticsReport({
      githubTested: true,
      cloudflareTested: true,
    });
    expect(testedReport.items.find((i) => i.id === 'github')?.state).toBe('Tested');
    expect(testedReport.items.find((i) => i.id === 'cloudflare')?.state).toBe('Tested');
  });

  it('provides actionable non-auto-retry recovery guidance for all 8 failure modes', () => {
    expect(FAILURE_RECOVERY_GUIDES.length).toBe(8);
    for (const guide of FAILURE_RECOVERY_GUIDES) {
      expect(guide.autoRetryAllowed).toBe(false);
      expect(guide.steps.length).toBeGreaterThan(0);
      expect(getFailureRecoveryGuide(guide.code).title).toBe(guide.title);
    }
  });

  it('generates truthful AI Host setup guides with verification steps and keeps Consumer Gemini Unsupported', () => {
    const geminiConsumer = generateHostSetupGuide('gemini_consumer');
    expect(geminiConsumer.directMcpSupport).toBe(false);
    expect(geminiConsumer.configSnippet).toBeNull();
    expect(geminiConsumer.liveVerified).toBe(false);

    for (const host of AI_HOST_COMPATIBILITY_REGISTRY) {
      const guide = generateHostSetupGuide(host.id, 'https://staging.example.com');
      expect(guide.verificationSteps.length).toBeGreaterThan(0);
      expect(guide.liveVerified).toBe(false);
      if (host.supported) {
        expect(guide.directMcpSupport).toBe(true);
        expect(guide.endpoint).toBe('https://staging.example.com/v2/mcp');
        expect(guide.configSnippet).toContain('oauth2');
      }
    }
  });

  it('runs read-only acceptance suite honestly without faking PASS for unconfigured checks', async () => {
    await registerSelectedLocalFile({
      name: 'acceptance.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('Novel Agent M6 acceptance check'),
    });

    const results = await runReadOnlyAcceptanceSuite({
      publicGitHubRepo: '',
      mcpOrigin: '',
    });
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId.files_local.status).toBe('PASS');
    expect(byId.files_local.evidence).toContain('1 user-approved RAM file');
    expect(byId.github_public.status).toBe('NOT TESTED');
    expect(byId.browser_companion.status).toBe('BLOCKED');
    expect(byId.cloudflare_readonly.status).toBe('NOT TESTED');
    expect(byId.mcp_discovery.status).toBe('NOT TESTED');
  });

  it('flags non-JSON SPA HTML response on MCP discovery as FAIL honestly', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.github.com/repos/tmjain13/Novel-agent-')) {
        return new Response(
          JSON.stringify({
            full_name: 'tmjain13/Novel-agent-',
            default_branch: 'main',
            visibility: 'public',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    const results = await runReadOnlyAcceptanceSuite({
      publicGitHubRepo: 'tmjain13/Novel-agent-',
      mcpOrigin: 'https://novaka.example.com',
      fetchImpl: fakeFetch,
    });
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId.github_public.status).toBe('PASS');
    expect(byId.mcp_discovery.status).toBe('FAIL');
    expect(byId.mcp_discovery.evidence).toContain('non-JSON');
  });

  it('ships lightweight desktop installation guide and portable launch scripts (no Electron)', async () => {
    const guide = await fs.readFile(path.resolve('companion/DESKTOP_INSTALL_GUIDE.md'), 'utf8');
    expect(guide).toContain('Windows');
    expect(guide).toContain('macOS');
    expect(guide).toContain('Linux');
    expect(guide).toContain('Android');
    expect(guide).toContain('Uninstall');
    expect(guide).toContain('Pairing Recovery');

    const sh = await fs.readFile(path.resolve('companion/scripts/start-companion.sh'), 'utf8');
    expect(sh).toContain('companion/src/index.ts');
    expect(sh).toContain('127.0.0.1');

    const bat = await fs.readFile(path.resolve('companion/scripts/start-companion.bat'), 'utf8');
    expect(bat).toContain('companion/src/index.ts');
    expect(bat).toContain('127.0.0.1');
  });
});
