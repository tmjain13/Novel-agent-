import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import { JsonSchema } from '../../agent/schemaValidator';
import { ImportedOpenApiSpec, ImportedRestOperation, OpenApiParameterSpec } from './openApiTypes';
import {
  assertSafeOpenApiTree,
  classifyRestOperationRisk,
  validateApiBaseUrl,
} from './openApiValidator';

const ALLOWED_METHODS = ['get', 'head', 'options', 'post', 'put', 'patch', 'delete'] as const;
const MAX_SPEC_BYTES = 500_000;
const MAX_OPERATIONS = 50;

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

function resolveLocalRef(root: Record<string, unknown>, ref: string, seen = new Set<string>()): unknown {
  if (!ref.startsWith('#/')) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `External $ref rejected: "${ref}".`,
      { retryable: false }
    );
  }
  if (seen.has(ref)) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `Circular local $ref detected: "${ref}".`,
      { retryable: false }
    );
  }
  seen.add(ref);
  const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !(part in (cur as Record<string, unknown>))) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Unresolved local $ref: "${ref}".`,
        { retryable: false }
      );
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  if (cur && typeof cur === 'object' && '$ref' in (cur as Record<string, unknown>)) {
    return resolveLocalRef(root, String((cur as Record<string, unknown>).$ref), seen);
  }
  return cur;
}

function toSafeJsonSchema(root: Record<string, unknown>, raw: unknown, depth = 0): JsonSchema {
  if (depth > 8 || !raw || typeof raw !== 'object') {
    return { type: 'object', additionalProperties: true };
  }
  const obj = raw as Record<string, unknown>;
  const resolved = typeof obj.$ref === 'string'
    ? (resolveLocalRef(root, obj.$ref) as Record<string, unknown>)
    : obj;

  const t = resolved.type;
  if (t === 'string') {
    const out: JsonSchema = { type: 'string' };
    if (typeof resolved.minLength === 'number') out.minLength = resolved.minLength;
    if (typeof resolved.maxLength === 'number') out.maxLength = Math.min(resolved.maxLength, 10_000);
    if (Array.isArray(resolved.enum)) out.enum = resolved.enum.slice(0, 100);
    return out;
  }
  if (t === 'integer' || t === 'number') {
    const out: JsonSchema = { type: t };
    if (typeof resolved.minimum === 'number') out.minimum = resolved.minimum;
    if (typeof resolved.maximum === 'number') out.maximum = resolved.maximum;
    return out;
  }
  if (t === 'boolean') return { type: 'boolean' };
  if (t === 'array') {
    return {
      type: 'array',
      items: resolved.items ? toSafeJsonSchema(root, resolved.items, depth + 1) : { type: 'string' },
      maxItems: typeof resolved.maxItems === 'number' ? Math.min(resolved.maxItems, 100) : 100,
    };
  }
  const props: Record<string, JsonSchema> = {};
  if (resolved.properties && typeof resolved.properties === 'object') {
    for (const [k, v] of Object.entries(resolved.properties as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      props[k] = toSafeJsonSchema(root, v, depth + 1);
    }
  }
  return {
    type: 'object',
    properties: props,
    required: Array.isArray(resolved.required)
      ? resolved.required.filter((x): x is string => typeof x === 'string')
      : undefined,
    additionalProperties: resolved.additionalProperties === false ? false : true,
  };
}

/**
 * Parses and validates an OpenAPI 3.x JSON specification into a safe ImportedOpenApiSpec.
 * Does NOT bundle a YAML parser (zero new dependencies); YAML inputs receive a clear conversion message.
 */
export function importOpenApiJsonSpec(rawText: string, overrideSpecId?: string): ImportedOpenApiSpec {
  if (!rawText || typeof rawText !== 'string') {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'OpenAPI spec text is required.', {
      retryable: false,
    });
  }
  const bytes = new TextEncoder().encode(rawText).byteLength;
  if (bytes > MAX_SPEC_BYTES) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `OpenAPI spec exceeds maximum size (${MAX_SPEC_BYTES} bytes).`,
      { retryable: false }
    );
  }

  let parsed: unknown;
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{')) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'Only OpenAPI 3.x JSON specifications are supported directly without extra YAML dependencies. Convert YAML to JSON before importing.',
      { retryable: false }
    );
  }
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Invalid JSON in OpenAPI specification.', {
      retryable: false,
    });
  }

  assertSafeOpenApiTree(parsed);

  const root = parsed as Record<string, unknown>;
  const openApiVersion = typeof root.openapi === 'string' ? root.openapi : '';
  if (!openApiVersion.startsWith('3.')) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `Unsupported OpenAPI version "${openApiVersion || 'missing'}". OpenAPI 3.x is required.`,
      { retryable: false }
    );
  }

  const info = (root.info || {}) as Record<string, unknown>;
  const title = typeof info.title === 'string' && info.title.trim() ? info.title.trim() : 'External REST API';
  const version = typeof info.version === 'string' && info.version.trim() ? info.version.trim() : '1.0.0';
  const specId = overrideSpecId?.trim() || slugify(title) || 'external_api';

  const servers = Array.isArray(root.servers) ? (root.servers as Array<Record<string, unknown>>) : [];
  const rawServerUrl = typeof servers[0]?.url === 'string' ? servers[0].url : '';
  if (!rawServerUrl) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'OpenAPI specification must declare at least one HTTPS server URL.',
      { retryable: false }
    );
  }
  if (/[?#{}]/.test(rawServerUrl)) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'OpenAPI server URL must not contain query strings, fragments, or unexpanded template variables.',
      { retryable: false }
    );
  }
  const baseUrlObj = validateApiBaseUrl(rawServerUrl);
  const baseUrl = baseUrlObj.toString().replace(/\/+$/, '');
  const allowedHost = baseUrlObj.hostname.toLowerCase();

  const pathsObj = (root.paths || {}) as Record<string, Record<string, unknown>>;
  const operations: ImportedRestOperation[] = [];
  const warnings: string[] = [];

  for (const [pathTemplate, pathItem] of Object.entries(pathsObj)) {
    if (!pathTemplate.startsWith('/') || pathTemplate.includes('..') || pathTemplate.includes('://')) {
      warnings.push(`Skipped unsafe path template "${pathTemplate}".`);
      continue;
    }
    if (!pathItem || typeof pathItem !== 'object') continue;

    const pathParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const methodKey of ALLOWED_METHODS) {
      const opObj = pathItem[methodKey] as Record<string, unknown> | undefined;
      if (!opObj || typeof opObj !== 'object') continue;
      if (operations.length >= MAX_OPERATIONS) {
        warnings.push(`Truncated import at maximum limit (${MAX_OPERATIONS} operations).`);
        break;
      }

      const method = methodKey.toUpperCase() as ImportedRestOperation['method'];
      const rawOpId =
        typeof opObj.operationId === 'string' && opObj.operationId.trim()
          ? opObj.operationId.trim()
          : `${methodKey}_${pathTemplate}`;
      const opId = slugify(rawOpId) || `${methodKey}_${operations.length + 1}`;
      const summary = typeof opObj.summary === 'string' ? opObj.summary.trim() : `${method} ${pathTemplate}`;
      const description = typeof opObj.description === 'string' ? opObj.description.trim() : summary;

      const combinedParams = [...pathParams, ...(Array.isArray(opObj.parameters) ? opObj.parameters : [])];
      const parameters: OpenApiParameterSpec[] = [];
      const props: Record<string, JsonSchema> = {};
      const required: string[] = [];

      for (const rawParam of combinedParams) {
        const param = (rawParam && typeof rawParam === 'object' && '$ref' in (rawParam as Record<string, unknown>)
          ? resolveLocalRef(root, String((rawParam as Record<string, unknown>).$ref))
          : rawParam) as Record<string, unknown> | null;
        if (!param || typeof param !== 'object') continue;
        const loc = param.in;
        const name = typeof param.name === 'string' ? param.name.trim() : '';
        if (!name || (loc !== 'path' && loc !== 'query')) continue;
        const schema = toSafeJsonSchema(root, param.schema);
        const isReq = loc === 'path' || param.required === true;
        parameters.push({
          name,
          location: loc,
          required: isReq,
          schema,
          description: typeof param.description === 'string' ? param.description : undefined,
        });
        props[name] = schema;
        if (isReq && !required.includes(name)) required.push(name);
      }

      let requestBodySchema: JsonSchema | null = null;
      const reqBody = opObj.requestBody as Record<string, unknown> | undefined;
      const content = reqBody?.content as Record<string, Record<string, unknown>> | undefined;
      const jsonContent = content?.['application/json'];
      if (jsonContent?.schema) {
        requestBodySchema = toSafeJsonSchema(root, jsonContent.schema);
        props.body = requestBodySchema;
        if (reqBody?.required === true && !required.includes('body')) {
          required.push('body');
        }
      }

      const risk = classifyRestOperationRisk(method, pathTemplate, opId, summary, description);
      const capabilityId = `openapi.ext.${specId}.${opId}`;

      operations.push({
        operationId: opId,
        capabilityId,
        method,
        pathTemplate,
        summary,
        description,
        parameters,
        requestBodySchema,
        inputSchema: {
          type: 'object',
          properties: props,
          required: required.length > 0 ? required : undefined,
          additionalProperties: false,
        },
        accessMode: risk.accessMode,
        riskLevel: risk.riskLevel,
        requiresApproval: risk.requiresApproval,
        reversible: risk.reversible,
        idempotent: risk.idempotent,
        tags: ['openapi', 'rest', methodKey, specId],
      });
    }
  }

  if (operations.length === 0) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'OpenAPI specification did not yield any valid operations.',
      { retryable: false }
    );
  }

  return { specId, title, version, baseUrl, allowedHost, operations, warnings };
}
