import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import { SupportedFileKind } from './fileTypes';

export const MAX_LOCAL_FILE_BYTES = 10 * 1024 * 1024; // 10 MB hard bound
export const MAX_ZIP_ENTRIES = 100;
export const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 5 * 1024 * 1024;
export const MAX_ZIP_EXPANSION_RATIO = 50;

const ALLOWED_EXTENSIONS = new Set<SupportedFileKind>([
  'txt',
  'md',
  'csv',
  'json',
  'html',
  'xml',
  'docx',
  'xlsx',
  'pdf',
]);

export function sanitizeOutputFilename(rawName: string, fallback = 'output.txt'): string {
  const base = (rawName || '')
    .split(/[\\/]/)
    .pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function detectFileKind(fileName: string, mimeType = ''): SupportedFileKind {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  if (ALLOWED_EXTENSIONS.has(ext as SupportedFileKind)) {
    return ext as SupportedFileKind;
  }
  const mt = mimeType.toLowerCase();
  if (mt.includes('markdown')) return 'md';
  if (mt.includes('csv')) return 'csv';
  if (mt.includes('json')) return 'json';
  if (mt.includes('html')) return 'html';
  if (mt.includes('xml')) return 'xml';
  if (mt.includes('pdf')) return 'pdf';
  if (mt.includes('wordprocessingml')) return 'docx';
  if (mt.includes('spreadsheetml')) return 'xlsx';
  if (mt.startsWith('text/')) return 'txt';

  throw new ExecutionError(
    ExecutionErrorCode.INVALID_TASK,
    `Unsupported file type for "${sanitizeOutputFilename(fileName)}". Supported: txt, md, csv, json, html, xml, docx, xlsx, pdf.`,
    { retryable: false }
  );
}

export function assertValidFileSize(byteLength: number, maxBytes = MAX_LOCAL_FILE_BYTES): void {
  if (!Number.isFinite(byteLength) || byteLength < 0) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Invalid file byte length.', {
      retryable: false,
    });
  }
  if (byteLength > maxBytes) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `File size (${byteLength} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`,
      { retryable: false }
    );
  }
}

/**
 * Rejects XXE / DTD / ENTITY expansion attacks in XML and Office XML payloads.
 */
export function assertSafeXmlContent(xmlText: string): void {
  if (/<!DOCTYPE\b/i.test(xmlText) || /<!ENTITY\b/i.test(xmlText)) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      'Unsafe XML rejected: DOCTYPE and ENTITY declarations are blocked (XXE/expansion protection).',
      { retryable: false }
    );
  }
  // Bound nesting depth roughly via open-tag stack
  let depth = 0;
  let maxDepth = 0;
  const tagRe = /<\/?([A-Za-z_][\w:.-]*)[^>]*(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xmlText)) !== null) {
    const full = match[0];
    if (full.startsWith('</')) {
      depth = Math.max(0, depth - 1);
    } else if (!match[2]) {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
      if (maxDepth > 120) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          'XML exceeds maximum safe nesting depth (120).',
          { retryable: false }
        );
      }
    }
  }
}

export function assertSafeZipEntryName(entryName: string): string {
  if (
    !entryName ||
    entryName.startsWith('/') ||
    entryName.startsWith('\\') ||
    entryName.includes('\\') ||
    entryName.includes('\0') ||
    entryName.split('/').some((seg) => seg === '..')
  ) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Unsafe archive entry path rejected: "${sanitizeOutputFilename(entryName)}".`,
      { retryable: false }
    );
  }
  return entryName;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
