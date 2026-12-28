import { VerificationStatus } from './contracts';
import { AdapterVerificationResult } from './executionAdapters';

const SHA_HEX_RE = /^[a-f0-9]{7,64}$/i;
const AUTH_CHALLENGE_RE = /\b(captcha|recaptcha|hcaptcha|sign in|log in|login required|two-factor|2fa|mfa|verification code|access denied|session expired)\b/i;

export interface VerificationExpectation {
  expectedSha?: string;
  previousSha?: string;
  requireChangedSha?: boolean;
  expectedByteLength?: number;
  expectedSha256?: string;
  expectedOrigin?: string;
  expectedUrlSubstring?: string;
  expectedJsonKeys?: string[];
  requireNonEmptyCollection?: boolean;
}

/**
 * Verifies GitHub connector output beyond HTTP 200 status.
 * Checks commit/blob SHA validity, before/after state transitions, and envelope structure.
 */
export function verifyGitHubOutcome(
  operation: string,
  raw: unknown,
  expected: VerificationExpectation = {}
): AdapterVerificationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'github_state_verification',
      evidenceRefs: [`op:${operation}`],
      explanation: `GitHub ${operation} returned empty or non-object payload.`,
    };
  }
  const obj = raw as Record<string, unknown>;

  if (operation === 'update_file' || operation === 'create_commit') {
    const commitObj = obj.commit && typeof obj.commit === 'object' ? (obj.commit as Record<string, unknown>) : null;
    const sha = typeof commitObj?.sha === 'string' ? commitObj.sha : typeof obj.sha === 'string' ? obj.sha : '';
    if (!sha || !SHA_HEX_RE.test(sha)) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'github_commit_sha_check',
        evidenceRefs: [`op:${operation}`],
        explanation: 'GitHub write response did not contain a valid commit SHA; cannot confirm state mutation.',
      };
    }
    if (expected.expectedSha && sha !== expected.expectedSha) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'github_commit_sha_check',
        evidenceRefs: [`actual_sha:${sha}`, `expected_sha:${expected.expectedSha}`],
        explanation: `Commit SHA mismatch (expected ${expected.expectedSha}, got ${sha}).`,
      };
    }
    if (expected.requireChangedSha && expected.previousSha && sha === expected.previousSha) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'github_commit_sha_check',
        evidenceRefs: [`unchanged_sha:${sha}`],
        explanation: `Repository SHA did not advance from ${expected.previousSha}.`,
      };
    }
    return {
      outcome: VerificationStatus.Completed,
      method: 'github_commit_sha_check',
      evidenceRefs: [`commit:${sha}`],
      explanation: `Verified GitHub commit SHA ${sha}.`,
    };
  }

  if (operation === 'read_file') {
    const sha = typeof obj.sha === 'string' ? obj.sha : '';
    if (!sha || !SHA_HEX_RE.test(sha)) {
      return {
        outcome: VerificationStatus.PartiallyCompleted,
        method: 'github_file_sha_check',
        evidenceRefs: [`op:${operation}`],
        explanation: 'GitHub file response lacked a valid blob SHA.',
      };
    }
    if (expected.expectedSha && sha !== expected.expectedSha) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'github_file_sha_check',
        evidenceRefs: [`actual_blob:${sha}`, `expected_blob:${expected.expectedSha}`],
        explanation: `GitHub file blob SHA mismatch (expected ${expected.expectedSha}, got ${sha}).`,
      };
    }
    return {
      outcome: VerificationStatus.Completed,
      method: 'github_file_sha_check',
      evidenceRefs: [`blob:${sha}`],
      explanation: `Verified GitHub file blob SHA ${sha}.`,
    };
  }

  const listKeys = ['repositories', 'branches', 'commits', 'issues', 'runs'];
  for (const key of listKeys) {
    if (key in obj && !Array.isArray(obj[key])) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'github_state_verification',
        evidenceRefs: [`invalid_field:${key}`],
        explanation: `GitHub ${operation} returned non-array field "${key}".`,
      };
    }
    if (key in obj && Array.isArray(obj[key])) {
      const len = (obj[key] as unknown[]).length;
      if (expected.requireNonEmptyCollection && len === 0) {
        return {
          outcome: VerificationStatus.PartiallyCompleted,
          method: 'github_state_verification',
          evidenceRefs: [`${key}:0`],
          explanation: `GitHub ${operation} returned empty "${key}" collection.`,
        };
      }
      return {
        outcome: VerificationStatus.Completed,
        method: 'github_state_verification',
        evidenceRefs: [`op:${operation}`, `${key}:${len}`],
        explanation: `Verified GitHub ${operation} payload (${len} ${key}).`,
      };
    }
  }

  return {
    outcome: VerificationStatus.Completed,
    method: 'github_state_verification',
    evidenceRefs: [`op:${operation}`, `keys:${Object.keys(obj).length}`],
    explanation: `Verified structured GitHub ${operation} object (${Object.keys(obj).length} fields).`,
  };
}

/**
 * Verifies local file artifacts using SHA-256 checksum, byte length, and local-only guarantee.
 */
export function verifyFileOutcome(
  operation: string,
  raw: unknown,
  expected: VerificationExpectation = {}
): AdapterVerificationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'local_file_checksum_check',
      evidenceRefs: [`op:${operation}`],
      explanation: `File operation "${operation}" returned empty or invalid payload.`,
    };
  }
  const obj = raw as Record<string, unknown>;

  if (operation === 'list_selected') {
    if (!Array.isArray(obj.files)) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'local_file_inventory_check',
        evidenceRefs: ['invalid:files'],
        explanation: 'File inventory response did not contain a files array.',
      };
    }
    return {
      outcome: VerificationStatus.Completed,
      method: 'local_file_inventory_check',
      evidenceRefs: [`files:${obj.files.length}`],
      explanation: `Verified ${obj.files.length} user-selected RAM file handle(s).`,
    };
  }

  const sha256 = typeof obj.sha256 === 'string' ? obj.sha256 : '';
  const byteLength = typeof obj.byteLength === 'number' ? obj.byteLength : null;

  if (operation === 'prepare_export' && obj.uploadedToServer === true) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'local_file_checksum_check',
      evidenceRefs: ['policy_violation:uploadedToServer'],
      explanation: 'Local export reported unexpected server upload flag.',
    };
  }

  if (expected.expectedSha256 && (!sha256 || sha256.toLowerCase() !== expected.expectedSha256.toLowerCase())) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'local_file_checksum_check',
      evidenceRefs: [`actual_sha256:${sha256 || 'missing'}`, `expected_sha256:${expected.expectedSha256}`],
      explanation: 'Local file SHA-256 checksum mismatch.',
    };
  }

  if (expected.expectedByteLength !== undefined && byteLength !== expected.expectedByteLength) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'local_file_checksum_check',
      evidenceRefs: [`actual_bytes:${String(byteLength)}`, `expected_bytes:${expected.expectedByteLength}`],
      explanation: `File byte length mismatch (expected ${expected.expectedByteLength}, got ${String(byteLength)}).`,
    };
  }

  if (sha256 && !SHA_HEX_RE.test(sha256)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'local_file_checksum_check',
      evidenceRefs: ['invalid_sha256_format'],
      explanation: 'File SHA-256 checksum format is invalid.',
    };
  }

  return {
    outcome: sha256 ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
    method: 'local_file_checksum_check',
    evidenceRefs: sha256 ? [`sha256:${sha256}`, ...(byteLength !== null ? [`bytes:${byteLength}`] : [])] : [`op:${operation}`],
    explanation: sha256
      ? `Verified local artifact checksum ${sha256.slice(0, 16)}…${byteLength !== null ? ` (${byteLength} bytes)` : ''}.`
      : `Local file operation "${operation}" completed without checksum metadata.`,
  };
}

/**
 * Verifies Cloudflare read-only state inspection and ensures drafts never execute production deploys
 * and secret binding values are never leaked.
 */
export function verifyCloudflareOutcome(
  operation: string,
  raw: unknown,
  _expected: VerificationExpectation = {}
): AdapterVerificationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'cloudflare_state_verification',
      evidenceRefs: [`op:${operation}`],
      explanation: `Cloudflare ${operation} returned empty or non-object payload.`,
    };
  }
  const obj = raw as Record<string, unknown>;

  if (operation === 'prepare_pages_deployment_draft') {
    if (obj.productionDeployExecuted !== false) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'cloudflare_draft_check',
        evidenceRefs: ['policy_violation:productionDeployExecuted'],
        explanation: 'Deployment draft must explicitly confirm productionDeployExecuted === false.',
      };
    }
    return {
      outcome: VerificationStatus.Completed,
      method: 'cloudflare_draft_check',
      evidenceRefs: ['mode:draft_only', 'production_deploy:blocked'],
      explanation: 'Verified Cloudflare deployment draft created without mutating production.',
    };
  }

  // Ensure secret values are never exposed inside worker metadata bindings
  if (operation === 'get_worker_metadata' && JSON.stringify(obj).match(/"(secret_value|plaintext|api_key|private_key)"\s*:/i)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'cloudflare_secret_exposure_guard',
      evidenceRefs: ['policy_violation:secret_field_detected'],
      explanation: 'Cloudflare worker metadata contained a disallowed secret value field.',
    };
  }

  return {
    outcome: VerificationStatus.Completed,
    method: 'cloudflare_state_verification',
    evidenceRefs: [`op:${operation}`, `fields:${Object.keys(obj).length}`],
    explanation: `Verified read-only Cloudflare ${operation} state (${Object.keys(obj).length} fields).`,
  };
}

/**
 * Verifies Browser Companion navigation/DOM state and detects auth challenges or CAPTCHA blockers.
 */
export function verifyBrowserOutcome(
  operation: string,
  raw: unknown,
  expected: VerificationExpectation = {}
): AdapterVerificationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'browser_state_verification',
      evidenceRefs: [`op:${operation}`],
      explanation: `Browser operation "${operation}" returned no inspectable state.`,
    };
  }
  const obj = raw as Record<string, unknown>;
  const textDump = `${String(obj.title ?? '')} ${String(obj.textPreview ?? '')} ${String(obj.error ?? '')}`.trim();
  const pageUrl = typeof obj.url === 'string' ? obj.url : typeof obj.finalUrl === 'string' ? obj.finalUrl : '';

  if (obj.authChallengeDetected === true || AUTH_CHALLENGE_RE.test(textDump)) {
    return {
      outcome: VerificationStatus.BlockedByPermission,
      method: 'browser_auth_challenge_check',
      evidenceRefs: ['challenge:auth_or_captcha', ...(pageUrl ? [`url:${pageUrl.slice(0, 120)}`] : [])],
      explanation: 'Browser page shows an authentication challenge, login wall, or CAPTCHA requiring human intervention.',
    };
  }

  if (expected.expectedOrigin && pageUrl) {
    try {
      const actualOrigin = new URL(pageUrl).origin;
      if (actualOrigin !== expected.expectedOrigin) {
        return {
          outcome: VerificationStatus.Failed,
          method: 'browser_navigation_check',
          evidenceRefs: [`actual_origin:${actualOrigin}`, `expected_origin:${expected.expectedOrigin}`],
          explanation: `Browser navigation landed on unexpected origin "${actualOrigin}".`,
        };
      }
    } catch {
      return {
        outcome: VerificationStatus.Failed,
        method: 'browser_navigation_check',
        evidenceRefs: ['invalid_url'],
        explanation: 'Browser returned malformed page URL.',
      };
    }
  }

  if (expected.expectedUrlSubstring && pageUrl && !pageUrl.includes(expected.expectedUrlSubstring)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'browser_navigation_check',
      evidenceRefs: [`url_mismatch:${expected.expectedUrlSubstring}`],
      explanation: `Expected URL to contain "${expected.expectedUrlSubstring}".`,
    };
  }

  return {
    outcome: VerificationStatus.Completed,
    method: 'browser_state_verification',
    evidenceRefs: [`op:${operation}`, ...(pageUrl ? [`url:${pageUrl.slice(0, 120)}`] : [])],
    explanation: `Verified browser state for "${operation}"${pageUrl ? ` at ${pageUrl}` : ''}.`,
  };
}

/**
 * Verifies OpenAPI/REST responses beyond HTTP 200 status.
 * Rejects HTML error pages disguised as HTTP 200, empty bodies, or missing required JSON keys.
 */
export function verifyOpenApiOutcome(
  operation: string,
  raw: unknown,
  expected: VerificationExpectation = {}
): AdapterVerificationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'openapi_payload_verification',
      evidenceRefs: [`op:${operation}`],
      explanation: 'REST response object is missing or malformed.',
    };
  }
  const obj = raw as Record<string, unknown>;
  const status = Number(obj.status || 0);
  if (status < 200 || status >= 300) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'openapi_payload_verification',
      evidenceRefs: [`http:${status}`],
      explanation: `REST endpoint returned non-2xx HTTP ${status}.`,
    };
  }

  const contentType = typeof obj.contentType === 'string' ? obj.contentType.toLowerCase() : '';
  const data = obj.data;

  // Reject HTML SPA fallback or error pages returning HTTP 200 where JSON/API payload is expected
  if (
    contentType.includes('text/html') ||
    (typeof data === 'string' && /^\s*<!doctype html|^\s*<html/i.test(data))
  ) {
    return {
      outcome: VerificationStatus.Failed,
      method: 'openapi_payload_verification',
      evidenceRefs: [`http:${status}`, 'content:html_fallback'],
      explanation: `REST endpoint returned HTTP ${status} with HTML content instead of structured API data.`,
    };
  }

  if (data === undefined || data === null || (typeof data === 'string' && data.trim().length === 0)) {
    return {
      outcome: status === 204 ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
      method: 'openapi_payload_verification',
      evidenceRefs: [`http:${status}`, 'body:empty'],
      explanation: status === 204 ? 'Verified HTTP 204 No Content response.' : `REST endpoint returned HTTP ${status} with empty body.`,
    };
  }

  if (expected.expectedJsonKeys && expected.expectedJsonKeys.length > 0) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'openapi_payload_verification',
        evidenceRefs: [`http:${status}`, 'body:non_object'],
        explanation: 'Expected JSON object containing required keys, but received non-object payload.',
      };
    }
    const rec = data as Record<string, unknown>;
    const missing = expected.expectedJsonKeys.filter((k) => !(k in rec));
    if (missing.length > 0) {
      return {
        outcome: VerificationStatus.Failed,
        method: 'openapi_payload_verification',
        evidenceRefs: [`http:${status}`, `missing:${missing.join(',')}`],
        explanation: `REST JSON response missing expected key(s): ${missing.join(', ')}.`,
      };
    }
  }

  return {
    outcome: VerificationStatus.Completed,
    method: 'openapi_payload_verification',
    evidenceRefs: [`http:${status}`, `bytes:${Number(obj.byteLength || 0)}`, `op:${operation}`],
    explanation: `Verified HTTP ${status} structured response for "${operation}".`,
  };
}

/**
 * Dispatches connector-specific independent verification.
 */
export function verifyConnectorOutcome(
  connectorId: string,
  operation: string,
  raw: unknown,
  expected: VerificationExpectation = {}
): AdapterVerificationResult {
  if (connectorId.startsWith('github.')) return verifyGitHubOutcome(operation, raw, expected);
  if (connectorId.startsWith('files.')) return verifyFileOutcome(operation, raw, expected);
  if (connectorId.startsWith('cloudflare.')) return verifyCloudflareOutcome(operation, raw, expected);
  if (connectorId.startsWith('browser.')) return verifyBrowserOutcome(operation, raw, expected);
  if (connectorId.startsWith('openapi.')) return verifyOpenApiOutcome(operation, raw, expected);

  if (raw === null || raw === undefined) {
    return {
      outcome: VerificationStatus.NotVerifiable,
      method: 'generic_payload_check',
      evidenceRefs: [`connector:${connectorId}`],
      explanation: `No payload returned for "${operation}".`,
    };
  }
  return {
    outcome: VerificationStatus.Completed,
    method: 'generic_payload_check',
    evidenceRefs: [`connector:${connectorId}`, `op:${operation}`],
    explanation: `Verified non-empty structured output for "${operation}".`,
  };
}
