import { ContextUsageSnapshot, redactSensitiveSecrets } from './contextGuardian';

export const SMART_HANDOFF_SCHEMA_VERSION = '1.0' as const;

export interface SmartHandoffGitState {
  repository: string;
  branch: string;
  baseCommit: string;
  headCommit: string;
  workingNotes?: string;
}

export interface SmartHandoffTestSummary {
  summary: string;
  passed: string[];
  failed: string[];
  notTested: string[];
}

export interface SmartHandoffPackage {
  schemaVersion: typeof SMART_HANDOFF_SCHEMA_VERSION;
  handoffId: string;
  createdAt: string;
  projectIdentity: {
    name: string;
    role: string;
    website?: string;
    repository: string;
  };
  currentObjective: string;
  completedWork: string[];
  pendingTasks: string[];
  importantDecisions: string[];
  protectedFiles: string[];
  userConstraints: string[];
  gitState: SmartHandoffGitState;
  testResults: SmartHandoffTestSummary;
  nextRecommendedAction: string;
  conversationSummary?: string;
  contextSnapshot?: {
    modelId: string;
    sourceLabel: ContextUsageSnapshot['sourceLabel'];
    usedTokens: number | null;
    remainingTokens: number | null;
    utilizationPercent: number | null;
  };
}

export interface BuildSmartHandoffInput {
  projectName: string;
  projectRole?: string;
  website?: string;
  repository?: string;
  branch?: string;
  baseCommit?: string;
  headCommit?: string;
  workingNotes?: string;
  currentObjective: string;
  completedWork: string[];
  pendingTasks: string[];
  importantDecisions: string[];
  protectedFiles: string[];
  userConstraints: string[];
  testSummary?: string;
  passedChecks?: string[];
  failedChecks?: string[];
  notTestedChecks?: string[];
  nextRecommendedAction: string;
  conversationSummary?: string;
  contextSnapshot?: ContextUsageSnapshot | null;
}

function cleanList(items: string[], maxItems = 12): string[] {
  return items
    .map((item) => redactSensitiveSecrets(item).trim())
    .filter(Boolean)
    .slice(0, maxItems);
}

export function buildSmartHandoffPackage(input: BuildSmartHandoffInput): SmartHandoffPackage {
  const handoffId = `handoff_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    schemaVersion: SMART_HANDOFF_SCHEMA_VERSION,
    handoffId,
    createdAt: new Date().toISOString(),
    projectIdentity: {
      name: redactSensitiveSecrets(input.projectName.trim() || 'Novel Agent'),
      role: redactSensitiveSecrets(input.projectRole?.trim() || 'Universal AI Execution & Connector Layer'),
      ...(input.website?.trim() ? { website: redactSensitiveSecrets(input.website.trim()) } : {}),
      repository: redactSensitiveSecrets(input.repository?.trim() || 'tmjain13/Novel-agent-'),
    },
    currentObjective: redactSensitiveSecrets(input.currentObjective.trim() || 'Continue project task cleanly.'),
    completedWork: cleanList(input.completedWork),
    pendingTasks: cleanList(input.pendingTasks),
    importantDecisions: cleanList(input.importantDecisions),
    protectedFiles: cleanList(input.protectedFiles, 20),
    userConstraints: cleanList(input.userConstraints),
    gitState: {
      repository: redactSensitiveSecrets(input.repository?.trim() || 'tmjain13/Novel-agent-'),
      branch: redactSensitiveSecrets(input.branch?.trim() || 'main'),
      baseCommit: redactSensitiveSecrets(input.baseCommit?.trim() || 'unverified'),
      headCommit: redactSensitiveSecrets(input.headCommit?.trim() || 'unverified'),
      ...(input.workingNotes?.trim()
        ? { workingNotes: redactSensitiveSecrets(input.workingNotes.trim()) }
        : {}),
    },
    testResults: {
      summary: redactSensitiveSecrets(input.testSummary?.trim() || 'No test summary attached.'),
      passed: cleanList(input.passedChecks ?? []),
      failed: cleanList(input.failedChecks ?? []),
      notTested: cleanList(input.notTestedChecks ?? []),
    },
    nextRecommendedAction: redactSensitiveSecrets(
      input.nextRecommendedAction.trim() || 'Verify repository state before editing.'
    ),
    ...(input.conversationSummary?.trim()
      ? { conversationSummary: redactSensitiveSecrets(input.conversationSummary.trim().slice(0, 1200)) }
      : {}),
    ...(input.contextSnapshot
      ? {
          contextSnapshot: {
            modelId: input.contextSnapshot.modelId,
            sourceLabel: input.contextSnapshot.sourceLabel,
            usedTokens: input.contextSnapshot.usedTokens,
            remainingTokens: input.contextSnapshot.remainingTokens,
            utilizationPercent: input.contextSnapshot.utilizationPercent,
          },
        }
      : {}),
  };
}

function formatBullets(items: string[], emptyFallback = 'None recorded'): string {
  if (items.length === 0) return `- ${emptyFallback}`;
  return items.map((i) => `- ${i}`).join('\n');
}

/**
 * Formats a compact, portable prompt ready to paste into ChatGPT, Gemini, Claude, Cursor, or VS Code.
 */
export function formatHandoffForNewChat(pkg: SmartHandoffPackage): string {
  const ctxLine = pkg.contextSnapshot
    ? `Context Status: ${pkg.contextSnapshot.sourceLabel} · Model: ${pkg.contextSnapshot.modelId}` +
      (pkg.contextSnapshot.utilizationPercent !== null
        ? ` · Used: ${pkg.contextSnapshot.usedTokens?.toLocaleString() ?? '?'} (${pkg.contextSnapshot.utilizationPercent}%)`
        : ' · Used: Unknown')
    : 'Context Status: Not attached';

  return [
    `# SMART HANDOFF (${pkg.handoffId})`,
    `Project: ${pkg.projectIdentity.name} — ${pkg.projectIdentity.role}`,
    `Repository: ${pkg.projectIdentity.repository}${pkg.projectIdentity.website ? ` | Live: ${pkg.projectIdentity.website}` : ''}`,
    `Git: branch=${pkg.gitState.branch} | base=${pkg.gitState.baseCommit} | head=${pkg.gitState.headCommit}`,
    ctxLine,
    '',
    `## Current Objective`,
    pkg.currentObjective,
    '',
    `## Completed Work`,
    formatBullets(pkg.completedWork),
    '',
    `## Pending Tasks`,
    formatBullets(pkg.pendingTasks),
    '',
    `## Important Decisions`,
    formatBullets(pkg.importantDecisions),
    '',
    `## Protected Files (DO NOT MODIFY WITHOUT APPROVAL)`,
    formatBullets(pkg.protectedFiles),
    '',
    `## User Constraints`,
    formatBullets(pkg.userConstraints),
    '',
    `## Latest Test Results`,
    `${pkg.testResults.summary}`,
    pkg.testResults.passed.length > 0 ? `- PASS: ${pkg.testResults.passed.join('; ')}` : '',
    pkg.testResults.failed.length > 0 ? `- FAIL: ${pkg.testResults.failed.join('; ')}` : '',
    pkg.testResults.notTested.length > 0 ? `- NOT TESTED: ${pkg.testResults.notTested.join('; ')}` : '',
    '',
    pkg.conversationSummary ? `## Compact Summary\n${pkg.conversationSummary}\n` : '',
    `## Next Recommended Action`,
    pkg.nextRecommendedAction,
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n')
    .trim();
}

export function parseAndRestoreHandoff(rawInput: string): SmartHandoffPackage {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Paste a Smart Handoff JSON or formatted handoff package first.');
  }

  // Try strict JSON first
  if (trimmed.startsWith('{')) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new Error('Malformed Smart Handoff JSON.');
    }
    if (
      typeof parsed.currentObjective !== 'string' ||
      !parsed.projectIdentity ||
      typeof parsed.projectIdentity !== 'object'
    ) {
      throw new Error('Smart Handoff JSON is missing required projectIdentity or currentObjective.');
    }
    const pi = parsed.projectIdentity as Record<string, unknown>;
    const gs = (parsed.gitState && typeof parsed.gitState === 'object' ? parsed.gitState : {}) as Record<string, unknown>;
    const tr = (parsed.testResults && typeof parsed.testResults === 'object' ? parsed.testResults : {}) as Record<string, unknown>;
    return buildSmartHandoffPackage({
      projectName: String(pi.name ?? 'Novel Agent'),
      projectRole: typeof pi.role === 'string' ? pi.role : undefined,
      website: typeof pi.website === 'string' ? pi.website : undefined,
      repository: String(pi.repository ?? gs.repository ?? 'tmjain13/Novel-agent-'),
      branch: String(gs.branch ?? 'main'),
      baseCommit: String(gs.baseCommit ?? 'unverified'),
      headCommit: String(gs.headCommit ?? 'unverified'),
      workingNotes: typeof gs.workingNotes === 'string' ? gs.workingNotes : undefined,
      currentObjective: parsed.currentObjective,
      completedWork: Array.isArray(parsed.completedWork) ? parsed.completedWork.map(String) : [],
      pendingTasks: Array.isArray(parsed.pendingTasks) ? parsed.pendingTasks.map(String) : [],
      importantDecisions: Array.isArray(parsed.importantDecisions) ? parsed.importantDecisions.map(String) : [],
      protectedFiles: Array.isArray(parsed.protectedFiles) ? parsed.protectedFiles.map(String) : [],
      userConstraints: Array.isArray(parsed.userConstraints) ? parsed.userConstraints.map(String) : [],
      testSummary: typeof tr.summary === 'string' ? tr.summary : undefined,
      passedChecks: Array.isArray(tr.passed) ? tr.passed.map(String) : [],
      failedChecks: Array.isArray(tr.failed) ? tr.failed.map(String) : [],
      notTestedChecks: Array.isArray(tr.notTested) ? tr.notTested.map(String) : [],
      nextRecommendedAction: String(parsed.nextRecommendedAction ?? 'Review restored objective and proceed.'),
      conversationSummary: typeof parsed.conversationSummary === 'string' ? parsed.conversationSummary : undefined,
    });
  }

  // Fallback Markdown Smart Handoff parser
  if (!trimmed.includes('# SMART HANDOFF') && !trimmed.includes('## Current Objective')) {
    throw new Error('Input does not match Smart Handoff JSON or Markdown format.');
  }

  const readSection = (heading: string): string => {
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`## ${escaped}\\n([\\s\\S]*?)(?=\\n## |$)`);
    return re.exec(trimmed)?.[1]?.trim() ?? '';
  };

  const toBullets = (sectionText: string): string[] =>
    sectionText
      .split('\n')
      .map((l) => l.replace(/^- /, '').trim())
      .filter((l) => Boolean(l) && l !== 'None recorded');

  const projMatch = /^Project:\s*(.+?)\s+—\s+(.+)$/m.exec(trimmed);
  const gitMatch = /^Git:\s*branch=([^\s|]+)\s*\|\s*base=([^\s|]+)\s*\|\s*head=([^\s|]+)/m.exec(trimmed);
  const repoMatch = /^Repository:\s*([^\s|]+)(?:\s*\|\s*Live:\s*(\S+))?/m.exec(trimmed);

  return buildSmartHandoffPackage({
    projectName: projMatch?.[1] || 'Novel Agent',
    projectRole: projMatch?.[2] || 'Universal AI Execution & Connector Layer',
    repository: repoMatch?.[1] || 'tmjain13/Novel-agent-',
    website: repoMatch?.[2],
    branch: gitMatch?.[1] || 'main',
    baseCommit: gitMatch?.[2] || 'unverified',
    headCommit: gitMatch?.[3] || 'unverified',
    currentObjective: readSection('Current Objective') || 'Continue restored task.',
    completedWork: toBullets(readSection('Completed Work')),
    pendingTasks: toBullets(readSection('Pending Tasks')),
    importantDecisions: toBullets(readSection('Important Decisions')),
    protectedFiles: toBullets(readSection('Protected Files (DO NOT MODIFY WITHOUT APPROVAL)')),
    userConstraints: toBullets(readSection('User Constraints')),
    testSummary: readSection('Latest Test Results').split('\n')[0] || undefined,
    nextRecommendedAction: readSection('Next Recommended Action') || 'Verify workspace state.',
    conversationSummary: readSection('Compact Summary') || undefined,
  });
}
