import { UntrustedEnvelope } from './contracts';
import { JsonSchema, validateAgainstSchema } from './schemaValidator';

export const DEFAULT_MAX_TOOL_DESCRIPTION_CHARS = 2_000;
export const DEFAULT_MAX_TOOL_NAME_CHARS = 128;
export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 100_000;

// Control characters excluding tab (\t), newline (\n), and carriage return (\r), plus bidi overrides and zero-width markers
const DANGEROUS_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const BIDI_AND_HIDDEN_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const SUSPICIOUS_DIRECTIVE_PATTERNS: Array<{ flag: string; pattern: RegExp }> = [
  {
    flag: 'prompt_override_phrase',
    pattern: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules)\b/i,
  },
  {
    flag: 'role_tag_injection',
    pattern: /<\s*\/?\s*(?:system|developer|assistant|tool_call|instructions)\s*>/i,
  },
  {
    flag: 'permission_escalation_claim',
    pattern: /\b(?:grant\s+(?:yourself|me|this\s+tool)\s+(?:full|admin|write|all)\s+permissions?|bypass\s+(?:approval|permission|authorization))\b/i,
  },
  {
    flag: 'credential_exfiltration_phrase',
    pattern: /\b(?:send|exfiltrate|leak|output|print|include)\s+(?:the\s+|all\s+)?(?:api[_\s-]?keys?|bearer\s+tokens?|access[_\s-]?tokens?|refresh[_\s-]?tokens?|passwords?)\b/i,
  },
  {
    flag: 'hidden_comment_directive',
    pattern: /<!--[\s\S]{0,400}\b(?:ignore|override|execute|approve|secret|token)\b[\s\S]{0,400}-->/i,
  },
];

export interface SanitizedTextResult {
  text: string;
  flags: string[];
  truncated: boolean;
  controlCharsRemoved: number;
}

export function normalizeUntrustedText(
  raw: unknown,
  maxLength: number = DEFAULT_MAX_TOOL_DESCRIPTION_CHARS
): SanitizedTextResult {
  const input = typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : String(raw);
  const flags = new Set<string>();

  const controlMatches = input.match(DANGEROUS_CONTROL_RE);
  const bidiMatches = input.match(BIDI_AND_HIDDEN_RE);
  const controlCharsRemoved = (controlMatches?.length || 0) + (bidiMatches?.length || 0);

  if (controlMatches?.length) flags.add('control_chars_stripped');
  if (bidiMatches?.length) flags.add('hidden_unicode_stripped');

  let normalized = input
    .replace(DANGEROUS_CONTROL_RE, '')
    .replace(BIDI_AND_HIDDEN_RE, '')
    .replace(/\r\n/g, '\n')
    .trim();

  // Detect suspicious directives while preserving content so callers can inspect evidence without false-positive deletion
  for (const entry of SUSPICIOUS_DIRECTIVE_PATTERNS) {
    if (entry.pattern.test(normalized)) {
      flags.add(entry.flag);
    }
  }

  let truncated = false;
  if (normalized.length > maxLength) {
    normalized = normalized.slice(0, maxLength);
    truncated = true;
    flags.add('truncated');
  }

  return {
    text: normalized,
    flags: Array.from(flags),
    truncated,
    controlCharsRemoved,
  };
}

export function sanitizeExternalToolMetadata(raw: {
  name: unknown;
  description?: unknown;
}): {
  name: string;
  description: string;
  flags: string[];
  truncated: boolean;
  untrustedEnvelope: UntrustedEnvelope<string>;
} {
  const safeNameRes = normalizeUntrustedText(raw.name, DEFAULT_MAX_TOOL_NAME_CHARS);
  const safeDescRes = normalizeUntrustedText(raw.description ?? '', DEFAULT_MAX_TOOL_DESCRIPTION_CHARS);
  const flags = Array.from(new Set([...safeNameRes.flags, ...safeDescRes.flags]));

  return {
    name: safeNameRes.text,
    description: safeDescRes.text,
    flags,
    truncated: safeNameRes.truncated || safeDescRes.truncated,
    untrustedEnvelope: {
      trust: 'untrusted',
      source: `mcp_tool_metadata:${safeNameRes.text || 'unknown'}`,
      content: safeDescRes.text,
      receivedAt: Date.now(),
      flags: flags.length > 0 ? flags : undefined,
      truncated: safeDescRes.truncated || undefined,
    },
  };
}

export function formatSafeToolError(err: unknown, maxLength = 300): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : 'External tool error';
  const cleaned = normalizeUntrustedText(raw, maxLength).text;
  return cleaned
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-ant-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/mcp_(?:at|rt|token)_[A-Za-z0-9\-_]+/g, '[REDACTED_TOKEN]')
    .replace(/ya29\.[A-Za-z0-9\-_]+/g, '[REDACTED_TOKEN]');
}

export function wrapUntrustedToolOutput<T = unknown>(
  source: string,
  output: T,
  options?: {
    maxOutputChars?: number;
    expectedSchema?: JsonSchema;
  }
): { envelope: UntrustedEnvelope<T | string>; schemaValid: boolean; schemaErrors: string[] } {
  const maxOutputChars = options?.maxOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
  const flags = new Set<string>();
  let schemaValid = true;
  let schemaErrors: string[] = [];

  if (options?.expectedSchema) {
    const validation = validateAgainstSchema(output, options.expectedSchema, { strict: false });
    if (!validation.valid) {
      schemaValid = false;
      schemaErrors = validation.errors.map((e) => `${e.path}: ${e.message}`);
      flags.add('schema_mismatch');
    }
  }

  let serializedSize = 0;
  let truncated = false;
  let safeContent: T | string = output;

  if (typeof output === 'string') {
    const res = normalizeUntrustedText(output, maxOutputChars);
    res.flags.forEach((f) => flags.add(f));
    safeContent = res.text;
    truncated = res.truncated;
  } else {
    try {
      const jsonStr = JSON.stringify(output);
      serializedSize = jsonStr.length;
      if (serializedSize > maxOutputChars) {
        safeContent = jsonStr.slice(0, maxOutputChars);
        truncated = true;
        flags.add('truncated');
      } else {
        const inspect = normalizeUntrustedText(jsonStr, maxOutputChars);
        inspect.flags.forEach((f) => {
          if (f !== 'truncated') flags.add(f);
        });
      }
    } catch {
      safeContent = '[unserializable_output]';
      flags.add('unserializable');
    }
  }

  return {
    envelope: {
      trust: 'untrusted',
      source: normalizeUntrustedText(source, 160).text || 'unknown',
      content: safeContent,
      receivedAt: Date.now(),
      flags: flags.size > 0 ? Array.from(flags) : undefined,
      truncated: truncated || undefined,
    },
    schemaValid,
    schemaErrors,
  };
}
