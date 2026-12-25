/**
 * Lightweight, zero-dependency strict JSON Schema validator.
 * Rejects prototype-pollution keys, enforces bounded depth/array/key/payload sizes,
 * and never evaluates supplied strings as code.
 */

export type JsonSchemaPrimitiveType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';

export interface JsonSchema {
  type?: JsonSchemaPrimitiveType | JsonSchemaPrimitiveType[];
  description?: string;
  enum?: readonly unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
}

export interface SchemaValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: SchemaValidationError[];
}

export interface ValidateOptions {
  /** Reject keys not declared in `properties` unless `additionalProperties` explicitly allows them. */
  strict?: boolean;
  maxDepth?: number;
  maxArrayLength?: number;
  maxObjectKeys?: number;
  maxPayloadBytes?: number;
  maxErrors?: number;
}

const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_ARRAY_LENGTH = 500;
const DEFAULT_MAX_OBJECT_KEYS = 200;
const DEFAULT_MAX_PAYLOAD_BYTES = 262_144; // 256 KiB
const DEFAULT_MAX_ERRORS = 25;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getValueType(value: unknown): JsonSchemaPrimitiveType | 'unknown' {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'unknown';
    return Number.isInteger(value) ? 'integer' : 'number';
  }
  if (isPlainObject(value)) return 'object';
  return 'unknown';
}

function matchesSchemaType(value: unknown, expected: JsonSchemaPrimitiveType): boolean {
  const actual = getValueType(value);
  if (expected === 'number') {
    return actual === 'number' || actual === 'integer';
  }
  return actual === expected;
}

function deepEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => deepEquals(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEquals(a[k], b[k]));
  }
  return false;
}

function estimatePayloadBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') return Infinity;
    return new TextEncoder().encode(serialized).byteLength;
  } catch {
    return Infinity;
  }
}

export function hasDangerousPrototypeKey(
  value: unknown,
  maxDepth: number = DEFAULT_MAX_DEPTH,
  depth = 0
): string | null {
  if (depth > maxDepth || value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = hasDangerousPrototypeKey(value[i], maxDepth, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(value)) {
    return '[non-plain-object]';
  }
  const ownKeys = Object.getOwnPropertyNames(value);
  for (const key of ownKeys) {
    if (DANGEROUS_KEYS.has(key)) {
      return key;
    }
    const found = hasDangerousPrototypeKey(value[key], maxDepth, depth + 1);
    if (found) return found;
  }
  return null;
}

export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  options: ValidateOptions = {}
): ValidationResult {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxArrayLength = options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH;
  const maxObjectKeys = options.maxObjectKeys ?? DEFAULT_MAX_OBJECT_KEYS;
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  const maxErrors = options.maxErrors ?? DEFAULT_MAX_ERRORS;
  const strict = options.strict ?? false;

  const errors: SchemaValidationError[] = [];
  const pushError = (path: string, message: string) => {
    if (errors.length < maxErrors) {
      errors.push({ path, message });
    }
  };

  if (typeof value === 'object' && value !== null) {
    const dangerKey = hasDangerousPrototypeKey(value, maxDepth);
    if (dangerKey) {
      return {
        valid: false,
        errors: [
          {
            path: '$',
            message:
              dangerKey === '[non-plain-object]'
                ? 'Value contains an unsupported non-plain object instance.'
                : `Disallowed dangerous property key "${dangerKey}".`,
          },
        ],
      };
    }
  }

  const byteSize = estimatePayloadBytes(value);
  if (byteSize > maxPayloadBytes) {
    return {
      valid: false,
      errors: [
        {
          path: '$',
          message: `Input payload exceeds maximum allowed size (${maxPayloadBytes} bytes).`,
        },
      ],
    };
  }

  const checkNode = (node: unknown, nodeSchema: JsonSchema, path: string, depth: number) => {
    if (errors.length >= maxErrors) return;
    if (depth > maxDepth) {
      pushError(path, `Exceeded maximum nesting depth (${maxDepth}).`);
      return;
    }

    if (nodeSchema.type !== undefined) {
      const allowedTypes = Array.isArray(nodeSchema.type) ? nodeSchema.type : [nodeSchema.type];
      const ok = allowedTypes.some((t) => matchesSchemaType(node, t));
      if (!ok) {
        pushError(path, `Expected type ${allowedTypes.join(' | ')}, received ${getValueType(node)}.`);
        return;
      }
    }

    if (nodeSchema.enum !== undefined) {
      if (!nodeSchema.enum.some((entry) => deepEquals(node, entry))) {
        pushError(path, `Value is not one of the allowed enum values.`);
        return;
      }
    }

    if (typeof node === 'string') {
      if (nodeSchema.minLength !== undefined && node.length < nodeSchema.minLength) {
        pushError(path, `String length ${node.length} is shorter than minimum ${nodeSchema.minLength}.`);
      }
      if (nodeSchema.maxLength !== undefined && node.length > nodeSchema.maxLength) {
        pushError(path, `String length ${node.length} exceeds maximum ${nodeSchema.maxLength}.`);
      }
      return;
    }

    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        pushError(path, 'Numeric value must be finite.');
        return;
      }
      if (nodeSchema.minimum !== undefined && node < nodeSchema.minimum) {
        pushError(path, `Value ${node} is less than minimum ${nodeSchema.minimum}.`);
      }
      if (nodeSchema.maximum !== undefined && node > nodeSchema.maximum) {
        pushError(path, `Value ${node} exceeds maximum ${nodeSchema.maximum}.`);
      }
      return;
    }

    if (Array.isArray(node)) {
      if (node.length > maxArrayLength) {
        pushError(path, `Array length ${node.length} exceeds safety limit (${maxArrayLength}).`);
        return;
      }
      if (nodeSchema.minItems !== undefined && node.length < nodeSchema.minItems) {
        pushError(path, `Array length ${node.length} is less than minimum ${nodeSchema.minItems}.`);
      }
      if (nodeSchema.maxItems !== undefined && node.length > nodeSchema.maxItems) {
        pushError(path, `Array length ${node.length} exceeds maximum ${nodeSchema.maxItems}.`);
      }
      if (nodeSchema.items) {
        for (let i = 0; i < node.length; i++) {
          checkNode(node[i], nodeSchema.items, `${path}[${i}]`, depth + 1);
          if (errors.length >= maxErrors) return;
        }
      }
      return;
    }

    if (isPlainObject(node)) {
      const keys = Object.keys(node);
      if (keys.length > maxObjectKeys) {
        pushError(path, `Object key count ${keys.length} exceeds safety limit (${maxObjectKeys}).`);
        return;
      }

      if (nodeSchema.required) {
        for (const reqKey of nodeSchema.required) {
          if (!Object.prototype.hasOwnProperty.call(node, reqKey) || node[reqKey] === undefined) {
            pushError(`${path}.${reqKey}`, `Missing required property "${reqKey}".`);
          }
        }
      }

      const props = nodeSchema.properties || {};
      const disallowUnknown =
        nodeSchema.additionalProperties === false || (strict && nodeSchema.additionalProperties === undefined);

      for (const key of keys) {
        if (DANGEROUS_KEYS.has(key)) {
          pushError(`${path}.${key}`, `Disallowed dangerous property key "${key}".`);
          continue;
        }
        const childPath = `${path}.${key}`;
        if (Object.prototype.hasOwnProperty.call(props, key)) {
          checkNode(node[key], props[key], childPath, depth + 1);
        } else if (disallowUnknown) {
          pushError(childPath, `Unexpected property "${key}".`);
        } else if (nodeSchema.additionalProperties && typeof nodeSchema.additionalProperties === 'object') {
          checkNode(node[key], nodeSchema.additionalProperties, childPath, depth + 1);
        }
        if (errors.length >= maxErrors) return;
      }
    }
  };

  checkNode(value, schema, '$', 0);

  return {
    valid: errors.length === 0,
    errors,
  };
}
