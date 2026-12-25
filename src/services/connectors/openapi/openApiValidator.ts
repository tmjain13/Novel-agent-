import { RiskLevel } from '../../agent/contracts';
import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import { CapabilityAccessMode } from '../../agent/permissionTypes';
import { validateExternalUrl } from '../shared/networkSecurity';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCKED_HEADERS = new Set([
  'host',
  'cookie',
  'set-cookie',
  'origin',
  'referer',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'proxy-authorization',
]);

const DESTRUCTIVE_HINT_RE = /\b(delete|remove|destroy|purge|drop|wipe|revoke|terminate|reset|truncate|erase|ban|disable_account)\b/i;
const SENSITIVE_HINT_RE = /\b(secret|token|password|credential|billing|payment|charge|transfer|refund|admin|permission|role|grant|key|export_all|webhook|deploy|publish)\b/i;
const WRITE_HINT_RE = /\b(create|update|write|modify|edit|patch|put|post|send|submit|trigger|execute|run|upload|import|set_|add_)\b/i;

/**
 * Recursively rejects prototype-pollution keys and external $ref pointers.
 */
export function assertSafeOpenApiTree(node: unknown, depth = 0): void {
  if (depth > 20) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'OpenAPI specification exceeds maximum nesting depth (20).',
      { retryable: false }
    );
  }
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    if (node.length > 500) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'OpenAPI array exceeds maximum element limit (500).',
        { retryable: false }
      );
    }
    for (const item of node) assertSafeOpenApiTree(item, depth + 1);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `OpenAPI specification contains forbidden key "${key}".`,
        { retryable: false }
      );
    }
    if (key === '$ref') {
      if (typeof value !== 'string' || !value.startsWith('#/')) {
        throw new ExecutionError(
          ExecutionErrorCode.PERMISSION_REQUIRED,
          `External or unsafe OpenAPI $ref rejected: "${String(value)}". Only local "#/..." refs are allowed.`,
          { retryable: false }
        );
      }
    }
    assertSafeOpenApiTree(value, depth + 1);
  }
}

export function validateApiBaseUrl(rawUrl: string): URL {
  return validateExternalUrl(rawUrl, { requireHttps: true });
}

export function assertSafeCustomHeader(name: string, value: string): void {
  const cleanName = name.trim();
  if (!/^[A-Za-z0-9-]+$/.test(cleanName)) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, `Invalid HTTP header name "${name}".`, {
      retryable: false,
    });
  }
  if (BLOCKED_HEADERS.has(cleanName.toLowerCase())) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Header "${cleanName}" cannot be set by external callers.`,
      { retryable: false }
    );
  }
  if (/[\r\n\0]/.test(value)) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `Header value for "${cleanName}" contains illegal control characters.`,
      { retryable: false }
    );
  }
}

/**
 * Conservative risk classification: never trusts HTTP method alone!
 * Even a GET endpoint mentioning delete/admin/secret/payment/token is escalated and gated.
 */
export function classifyRestOperationRisk(
  method: string,
  pathTemplate: string,
  operationId: string,
  summary: string,
  description: string
): {
  accessMode: CapabilityAccessMode;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  reversible: boolean;
  idempotent: boolean;
} {
  const upper = method.toUpperCase();
  const context = `${operationId} ${pathTemplate} ${summary} ${description}`;

  const hasDestructiveHint = DESTRUCTIVE_HINT_RE.test(context);
  const hasSensitiveHint = SENSITIVE_HINT_RE.test(context);
  const hasWriteHint = WRITE_HINT_RE.test(context);

  if (upper === 'DELETE' || hasDestructiveHint) {
    return {
      accessMode: CapabilityAccessMode.Write,
      riskLevel: hasSensitiveHint ? RiskLevel.Critical : RiskLevel.High,
      requiresApproval: true,
      reversible: false,
      idempotent: upper === 'DELETE',
    };
  }

  if (hasSensitiveHint) {
    return {
      accessMode: upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS' ? CapabilityAccessMode.Read : CapabilityAccessMode.Write,
      riskLevel: RiskLevel.High,
      requiresApproval: true,
      reversible: false,
      idempotent: upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS',
    };
  }

  if (upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || hasWriteHint) {
    return {
      accessMode: CapabilityAccessMode.Write,
      riskLevel: upper === 'PATCH' || upper === 'PUT' ? RiskLevel.Medium : RiskLevel.High,
      requiresApproval: true,
      reversible: upper === 'PUT' || upper === 'PATCH',
      idempotent: upper === 'PUT',
    };
  }

  return {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
  };
}
