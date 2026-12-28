import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONTEXT_THRESHOLDS,
  evaluateContextUsage,
  redactSensitiveSecrets,
} from '../services/guardian/contextGuardian';
import {
  buildSmartHandoffPackage,
  formatHandoffForNewChat,
  parseAndRestoreHandoff,
} from '../services/guardian/smartHandoff';
import { AI_HOST_COMPATIBILITY_REGISTRY } from '../services/mcp/aiHostRegistry';
import {
  buildUnifiedDiagnosticsReport,
  runReadOnlyAcceptanceSuite,
} from '../services/diagnostics/readinessDiagnostics';

describe('Milestone 7 — Release Candidate End-to-End Local Contracts', () => {
  it('enforces Context Guardian thresholds (70/85/95), secret redaction, and Smart Handoff round-trip', () => {
    expect(DEFAULT_CONTEXT_THRESHOLDS).toEqual({ advisory: 70, warning: 85, critical: 95 });

    const unknownSnap = evaluateContextUsage({ modelId: 'gpt-4o', hostId: 'chatgpt' });
    expect(unknownSnap.sourceLabel).toBe('Unknown');
    expect(unknownSnap.alertLevel).toBe('unknown');

    const advisory = evaluateContextUsage({
      modelId: 'gpt-4o',
      customCapacityTokens: 1000,
      reportedUsage: { totalTokens: 700, reportedBy: 'test-host' },
    });
    expect(advisory.alertLevel).toBe('advisory_70');

    const warning = evaluateContextUsage({
      modelId: 'gpt-4o',
      customCapacityTokens: 1000,
      reportedUsage: { totalTokens: 850, reportedBy: 'test-host' },
    });
    expect(warning.alertLevel).toBe('warning_85');

    const critical = evaluateContextUsage({
      modelId: 'gpt-4o',
      customCapacityTokens: 1000,
      reportedUsage: { totalTokens: 960, reportedBy: 'test-host' },
    });
    expect(critical.alertLevel).toBe('critical_95');

    const fakeGitHubToken = ['ghp', 'a'.repeat(24)].join('_');
    const fakeBearer = ['Bearer', ['eyJ', 'b'.repeat(20)].join('')].join(' ');
    const redacted = redactSensitiveSecrets(`Token=${fakeGitHubToken} Auth=${fakeBearer}`);
    expect(redacted).not.toContain(fakeGitHubToken);
    expect(redacted).not.toContain('eyJbbbb');
    expect(redacted).toContain('[REDACTED_GITHUB_TOKEN]');

    const pkg = buildSmartHandoffPackage({
      projectName: 'Novel Agent',
      repository: 'tmjain13/Novel-agent-',
      branch: 'release/novel-agent-rc1',
      baseCommit: '5553ab7f04cbc3bbf5014b07bc7c76b811e9b16f',
      headCommit: 'HEAD',
      currentObjective: `RC verification with secret ${fakeGitHubToken}`,
      completedWork: ['Milestone 6 readiness diagnostics'],
      pendingTasks: ['Owner live staging verification'],
      importantDecisions: ['Keep ENABLE_REMOTE_WRITES=false'],
      protectedFiles: ['worker/mcpWorker.ts', 'wrangler.jsonc', 'package.json', 'bun.lock'],
      userConstraints: ['Zero paid infrastructure', 'RAM-only BYOK keys'],
      nextRecommendedAction: 'Run final owner acceptance on deployed HTTPS staging.',
      contextSnapshot: warning,
    });

    const formatted = formatHandoffForNewChat(pkg);
    expect(formatted).toContain('# SMART HANDOFF');
    expect(formatted).not.toContain(fakeGitHubToken);

    const restored = parseAndRestoreHandoff(formatted);
    expect(restored.projectIdentity.name).toBe('Novel Agent');
    expect(restored.gitState.branch).toBe('release/novel-agent-rc1');
    expect(restored.currentObjective).not.toContain(fakeGitHubToken);
    expect(restored.protectedFiles).toContain('worker/mcpWorker.ts');
  });

  it('keeps Consumer Gemini strictly Unsupported and diagnostics truthful with ENABLE_REMOTE_WRITES locked', async () => {
    const geminiConsumer = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'gemini_consumer');
    expect(geminiConsumer).toBeDefined();
    expect(geminiConsumer?.supported).toBe(false);

    const diag = buildUnifiedDiagnosticsReport({
      companionHealth: null,
      companionPaired: false,
      mcpOrigin: '',
    });
    for (const id of ['companion', 'pairing', 'browser', 'github', 'cloudflare', 'mcp_endpoint']) {
      const state = diag.items.find((i) => i.id === id)?.state;
      expect(state).not.toBe('Connected');
      expect(state).not.toBe('Tested');
    }
    expect(diag.items.find((i) => i.id === 'companion')?.state).toBe('Unknown');
    expect(diag.items.find((i) => i.id === 'github')?.state).toBe('Not Configured');
    expect(diag.items.find((i) => i.id === 'cloudflare')?.state).toBe('Not Configured');
    expect(diag.items.find((i) => i.id === 'mcp_endpoint')?.state).toBe('Not Configured');

    const acceptance = await runReadOnlyAcceptanceSuite({ publicGitHubRepo: '', mcpOrigin: '' });
    expect(acceptance.find((a) => a.id === 'github_public')?.status).toBe('NOT TESTED');
    expect(acceptance.find((a) => a.id === 'cloudflare_readonly')?.status).toBe('NOT TESTED');
    expect(acceptance.find((a) => a.id === 'mcp_discovery')?.status).toBe('NOT TESTED');
  });

  it('ships complete non-technical user documentation and RC1 release notes', async () => {
    const userGuide = await fs.readFile(path.resolve('NOVEL_AGENT_USER_GUIDE.md'), 'utf8');
    expect(userGuide).toContain('ChatGPT');
    expect(userGuide).toContain('Claude');
    expect(userGuide).toContain('Gemini CLI');
    expect(userGuide).toContain('Consumer Gemini');
    expect(userGuide).toContain('Unsupported');
    expect(userGuide).toContain('ENABLE_REMOTE_WRITES=false');
    expect(userGuide).toContain('Context Guardian');
    expect(userGuide).toContain('Smart Handoff');
    expect(userGuide).toContain('Android');
    expect(userGuide).toContain('Offline');

    const releaseNotes = await fs.readFile(path.resolve('RELEASE_CANDIDATE_NOTES.md'), 'utf8');
    expect(releaseNotes).toContain('release/novel-agent-rc1');
    expect(releaseNotes).toContain('d94f128');
    expect(releaseNotes).toContain('aa45c71');
    expect(releaseNotes).toContain('5553ab7f04cbc3bbf5014b07bc7c76b811e9b16f');
    expect(releaseNotes).toContain('NOT TESTED');
    expect(releaseNotes).toContain('worker/mcpWorker.ts');
  });

  it('contains no hardcoded GitHub/OpenAI/Gemini secret patterns inside src/ or companion/', async () => {
    const secretRegexes = [
      new RegExp('AIza[0-9A-Za-z\\-_]{25,}'),
      new RegExp('ghp_[0-9A-Za-z]{20,}'),
      new RegExp('github_pat_[0-9A-Za-z_]{20,}'),
      new RegExp('sk-(?:ant-|proj-|or-v1-)?[0-9A-Za-z\\-_]{24,}'),
    ];

    async function walk(dir: string): Promise<string[]> {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (full === path.resolve('src/test')) continue;
          files.push(...(await walk(full)));
        } else if (/\.(ts|tsx|js|mjs|cjs|json)$/.test(entry.name)) {
          files.push(full);
        }
      }
      return files;
    }

    const targets = [...(await walk(path.resolve('src'))), ...(await walk(path.resolve('companion/src')))];
    const violations: string[] = [];

    for (const file of targets) {
      const text = await fs.readFile(file, 'utf8');
      for (const re of secretRegexes) {
        if (re.test(text)) {
          violations.push(`${path.relative(process.cwd(), file)} matched ${re.source}`);
        }
      }
    }

    expect(targets.length).toBeGreaterThan(20);
    expect(violations).toEqual([]);
  });
});
