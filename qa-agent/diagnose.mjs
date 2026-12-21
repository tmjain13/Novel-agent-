#!/usr/bin/env node
/**
 * Novel Agent — QA Diagnosis Layer (Level 2: Read-Only Diagnose)
 *
 * Works 100% FREE with zero API key using deterministic plain-language root-cause rules.
 * Optional BYOK analysis (--use-ai) reads QA_OPENROUTER_API_KEY from RAM env only and sends
 * ONLY redacted test names and error summaries — never manuscript prose or screenshots.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS_DIR = path.join(ROOT, 'qa-reports');
const LATEST_REPORT_JSON = path.join(REPORTS_DIR, 'latest-report.json');
const LATEST_DIAGNOSIS_JSON = path.join(REPORTS_DIR, 'latest-diagnosis.json');

function redactSecrets(input) {
  return String(input || '')
    .replace(/([?&]key=)[^&\s"'`]+/gi, '$1[REDACTED_KEY]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/sk-ant-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_ANTHROPIC_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{12,}/g, '[REDACTED_API_KEY]')
    .replace(/gsk_[0-9A-Za-z\-_]{12,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z\-_.]{12,}/gi, 'Bearer [REDACTED_TOKEN]')
    .slice(0, 500);
}

function classifyFailureRuleBased(test) {
  const err = test.error || '';
  if (/Content Security Policy|CSP|securitypolicyviolation/i.test(err)) {
    return {
      severity: 'High',
      confidence: 'Confirmed Failure',
      reproducible: 'Yes (automated CSP check)',
      likelyRootCause:
        'A script, style, or resource violated the strict Content-Security-Policy header from public/_headers.',
      suggestedFix:
        'Move any inline script into an external file under public/ or adjust the asset URL. Do NOT add unsafe-inline.',
    };
  }
  if (/horizontal overflow/i.test(err)) {
    return {
      severity: 'Medium',
      confidence: 'Confirmed Failure',
      reproducible: 'Yes (viewport width check)',
      likelyRootCause:
        'One or more elements exceed the screen width, causing sideways scrolling on mobile or narrow layouts.',
      suggestedFix:
        'Check fixed-width tables, long unbroken text/URLs, or flex rows missing flex-wrap / min-w-0.',
    };
  }
  if (/unnamed visible button/i.test(err)) {
    return {
      severity: 'Low',
      confidence: 'Confirmed Failure',
      reproducible: 'Yes (accessibility scan)',
      likelyRootCause: 'An icon-only button is missing an aria-label or readable text.',
      suggestedFix: 'Add a clear aria-label describing what the button does.',
    };
  }
  if (/Timed out|waiting for|toBeVisible/i.test(err)) {
    return {
      severity: 'Medium',
      confidence: 'Likely Guess (needs manual review)',
      reproducible: 'Unknown — re-run test to confirm',
      likelyRootCause:
        'A button, modal, or text label did not appear within the timeout (either renamed UI text, slow load, or hidden behind another element).',
      suggestedFix:
        'Compare the expected accessible label in tests/e2e/ with the current component, or check the captured screenshot.',
    };
  }
  if (/Page errors|ReferenceError|TypeError|Cannot read properties/i.test(err)) {
    return {
      severity: 'Critical',
      confidence: 'Confirmed Failure',
      reproducible: 'Likely deterministic runtime error',
      likelyRootCause: 'A JavaScript crash occurred while opening or interacting with the screen.',
      suggestedFix: 'Inspect the exact error stack and add a null/guard check before rendering or reading the property.',
    };
  }
  return {
    severity: 'Medium',
    confidence: 'Likely Guess (needs manual review)',
    reproducible: 'Re-run targeted test to verify',
    likelyRootCause: 'The automated check did not match the expected state on this screen.',
    suggestedFix: 'Review the redacted error message and screenshot before approving any code change.',
  };
}

async function optionalAiSummary(failedTests) {
  const apiKey = (process.env.QA_OPENROUTER_API_KEY || '').trim();
  if (!apiKey || !process.argv.includes('--use-ai') || failedTests.length === 0) {
    return null;
  }
  const safePayload = failedTests.slice(0, 10).map((t) => ({
    test: t.title,
    screen: t.file,
    viewport: t.project,
    error: redactSecrets(t.error),
  }));
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.QA_AI_MODEL || 'google/gemini-2.5-flash',
      messages: [
        {
          role: 'system',
          content:
            'You are a careful QA assistant explaining web app test failures to a non-developer in plain English. Clearly distinguish confirmed failures from guesses. Never invent facts or suggest weakening security.',
        },
        {
          role: 'user',
          content: JSON.stringify(safePayload),
        },
      ],
    }),
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  const text = json?.choices?.[0]?.message?.content;
  return typeof text === 'string' ? redactSecrets(text) : null;
}

async function main() {
  if (!fs.existsSync(LATEST_REPORT_JSON)) {
    console.error('No QA report found yet. Run npm run qa:quick or npm run qa:full first.');
    process.exit(1);
  }
  const report = JSON.parse(fs.readFileSync(LATEST_REPORT_JSON, 'utf-8'));
  const passed = report.tests.filter((t) => t.status === 'passed');
  const failed = report.tests.filter((t) => t.status === 'failed');
  const review = report.tests.filter((t) => t.status === 'review');

  const findings = failed.map((t) => ({
    test: t.title,
    file: t.file,
    project: t.project,
    error: redactSecrets(t.error),
    ...classifyFailureRuleBased(t),
  }));

  const aiNarrative = await optionalAiSummary(failed).catch(() => null);

  const diagnosis = {
    generatedAt: new Date().toISOString(),
    sourceRunId: report.runId,
    permissionLevel: 'Level 2: Diagnose (Read-Only — no files edited)',
    whatWasTested: `${report.totals.total} automated browser check(s) (${report.mode} mode)`,
    passedCount: passed.length,
    failedCount: failed.length,
    needsManualReviewCount: review.length,
    findings,
    aiNarrative:
      aiNarrative ||
      (failed.length === 0
        ? 'No failures detected in the latest run. Manual spot-checking with real provider accounts is still recommended before release.'
        : 'Rule-based plain-language analysis completed with zero AI cost. Set QA_OPENROUTER_API_KEY and pass --use-ai if you want an extra AI summary.'),
    note: 'Diagnostic mode never edits source code, deletes files, or changes deployment settings.',
  };

  fs.writeFileSync(LATEST_DIAGNOSIS_JSON, JSON.stringify(diagnosis, null, 2), 'utf-8');
  console.log(`[QA Diagnose] Saved plain-language diagnosis to qa-reports/latest-diagnosis.json (${findings.length} finding(s)).`);
}

main().catch((err) => {
  console.error('[QA Diagnose Error]', err.message);
  process.exit(1);
});
