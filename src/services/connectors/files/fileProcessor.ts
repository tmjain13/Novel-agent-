import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import { FileCompareResult, FileProcessingSummary, LocalFileHandle } from './fileTypes';
import {
  assertSafeXmlContent,
  assertSafeZipEntryName,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
  MAX_ZIP_EXPANSION_RATIO,
  MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
} from './fileValidation';

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function unescapeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripHtmlToText(html: string): string {
  return unescapeXmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function isPotentialCsvFormulaCell(rawCell: string): boolean {
  const unquoted = rawCell.trim().replace(/^"(.*)"$/, '$1');
  if (!unquoted) return false;
  if (/^[=+@\t\r]/.test(unquoted)) return true;
  if (/^-/.test(unquoted) && !/^-\d+(\.\d+)?$/.test(unquoted)) return true;
  return false;
}

function parseCsvSummary(csvText: string): {
  rows: number;
  columns: number;
  headers: string[];
  formulaInjectionCells: number;
} {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { rows: 0, columns: 0, headers: [], formulaInjectionCells: 0 };
  const headers = lines[0].split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  let formulaInjectionCells = 0;
  for (const line of lines) {
    for (const cell of line.split(',')) {
      if (isPotentialCsvFormulaCell(cell)) {
        formulaInjectionCells++;
      }
    }
  }
  return {
    rows: lines.length,
    columns: headers.length,
    headers: headers.slice(0, 50),
    formulaInjectionCells,
  };
}

function parseMarkdownSummary(mdText: string): { headings: string[]; codeBlocks: number; links: number } {
  const headings = mdText
    .split(/\r?\n/)
    .filter((l) => /^#{1,6}\s+/.test(l))
    .map((l) => l.trim().slice(0, 120))
    .slice(0, 40);
  const codeBlocks = Math.floor((mdText.match(/```/g) || []).length / 2);
  const links = (mdText.match(/\[[^\]]+\]\([^)]+\)/g) || []).length;
  return { headings, codeBlocks, links };
}

async function inflateRawBounded(compressed: Uint8Array, expectedLimit: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new ExecutionError(
      ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
      'DecompressionStream is unavailable in this environment for compressed ZIP entries.',
      { retryable: false }
    );
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > expectedLimit) {
      await reader.cancel().catch(() => {});
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Archive entry exceeded safe decompression size limit (ZIP bomb protection).',
        { retryable: false }
      );
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Zero-dependency bounded ZIP archive reader for DOCX/XLSX inspection.
 * Validates EOCD, central directory entry count, path traversal, encryption flag,
 * per-entry/total uncompressed sizes, and compression ratio.
 */
export async function readBoundedZipEntries(
  zipBytes: Uint8Array,
  wantedEntryFilter: (name: string) => boolean
): Promise<{ entries: string[]; contents: Map<string, Uint8Array> }> {
  if (zipBytes.byteLength < 22) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Archive is too small to be a valid ZIP.', {
      retryable: false,
    });
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const searchStart = Math.max(0, zipBytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Malformed archive: missing ZIP end record.', {
      retryable: false,
    });
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Archive contains ${totalEntries} entries, exceeding maximum allowed limit (${MAX_ZIP_ENTRIES}).`,
      { retryable: false }
    );
  }
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries: string[] = [];
  const contents = new Map<string, Uint8Array>();

  let offset = cdOffset;
  let totalExtracted = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > zipBytes.byteLength || view.getUint32(offset, true) !== 0x02014b50) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Malformed archive: invalid central directory entry.', {
        retryable: false,
      });
    }
    const gpFlag = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const uncompSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);

    if (offset + 46 + nameLen > zipBytes.byteLength) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Malformed archive: truncated entry name.', {
        retryable: false,
      });
    }
    const rawName = decoder.decode(zipBytes.subarray(offset + 46, offset + 46 + nameLen));
    const entryName = assertSafeZipEntryName(rawName);
    entries.push(entryName);

    offset += 46 + nameLen + extraLen + commentLen;

    if (!wantedEntryFilter(entryName)) continue;

    if ((gpFlag & 0x01) !== 0) {
      throw new ExecutionError(ExecutionErrorCode.PERMISSION_REQUIRED, `Encrypted archive entry "${entryName}" is unsupported.`, {
        retryable: false,
      });
    }
    if (uncompSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Archive entry "${entryName}" exceeds uncompressed size limit (${MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES} bytes).`,
        { retryable: false }
      );
    }
    if (compSize > 0 && uncompSize / compSize > MAX_ZIP_EXPANSION_RATIO) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Archive entry "${entryName}" exceeded safe compression ratio (ZIP bomb protection).`,
        { retryable: false }
      );
    }
    if (localHeaderOffset + 30 > zipBytes.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, `Malformed archive: invalid local header for "${entryName}".`, {
        retryable: false,
      });
    }
    const lNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBytes.byteLength) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, `Malformed archive: truncated payload for "${entryName}".`, {
        retryable: false,
      });
    }
    const slice = zipBytes.subarray(dataStart, dataEnd);
    let extracted: Uint8Array;
    if (method === 0) {
      extracted = slice;
    } else if (method === 8) {
      extracted = await inflateRawBounded(slice, Math.min(MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES, MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES - totalExtracted));
    } else {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Unsupported ZIP compression method (${method}) for "${entryName}".`,
        { retryable: false }
      );
    }
    totalExtracted += extracted.byteLength;
    if (totalExtracted > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Archive total extracted size exceeded safety limit.',
        { retryable: false }
      );
    }
    contents.set(entryName, extracted);
  }

  return { entries, contents };
}

function extractXmlTextRuns(xml: string): string {
  assertSafeXmlContent(xml);
  const parts: string[] = [];
  const re = /<(?:w:t|t)(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:t|t)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    parts.push(unescapeXmlEntities(m[1]));
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function attemptBasicPdfTextExtraction(bytes: Uint8Array): { text: string; limitations: string[] } {
  const header = decodeUtf8(bytes.subarray(0, 8));
  if (!header.startsWith('%PDF-')) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'File does not contain a valid %PDF- header.', {
      retryable: false,
    });
  }
  const raw = decodeUtf8(bytes);
  const pieces: string[] = [];
  const literalRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = literalRe.exec(raw)) !== null && pieces.length < 500) {
    const cleaned = m[1]
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '')
      .replace(/\\t/g, ' ')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\')
      .trim();
    if (cleaned) pieces.push(cleaned);
  }
  const limitations = [
    'Zero-dependency basic PDF literal text extractor only.',
    'Compressed FlateDecode streams, CID fonts, complex tables, and scanned/OCR PDFs are not fully parsed without a dedicated PDF/OCR engine.',
  ];
  return { text: pieces.join(' '), limitations };
}

export async function processLocalFile(handle: LocalFileHandle): Promise<{
  summary: FileProcessingSummary;
  fullText: string;
}> {
  handle.stage = 'read';
  let fullText = '';
  let structure: Record<string, unknown> = {};
  const limitations: string[] = [];

  switch (handle.kind) {
    case 'txt':
      fullText = decodeUtf8(handle.bytes);
      break;
    case 'md':
      fullText = decodeUtf8(handle.bytes);
      structure = parseMarkdownSummary(fullText);
      break;
    case 'csv': {
      fullText = decodeUtf8(handle.bytes);
      const csvSummary = parseCsvSummary(fullText);
      structure = csvSummary;
      if (csvSummary.formulaInjectionCells > 0) {
        limitations.push(
          `Detected ${csvSummary.formulaInjectionCells} CSV cell(s) starting with spreadsheet formula prefixes (=, +, -, @, tab, or CR); treat exported values as untrusted.`
        );
      }
      break;
    }
    case 'json': {
      fullText = decodeUtf8(handle.bytes);
      const parsed = JSON.parse(fullText) as unknown;
      structure = Array.isArray(parsed)
        ? { rootType: 'array', length: parsed.length }
        : parsed && typeof parsed === 'object'
          ? { rootType: 'object', topLevelKeys: Object.keys(parsed as Record<string, unknown>).slice(0, 50) }
          : { rootType: typeof parsed };
      break;
    }
    case 'html': {
      const rawHtml = decodeUtf8(handle.bytes);
      const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      fullText = stripHtmlToText(rawHtml);
      structure = { title: titleMatch ? unescapeXmlEntities(titleMatch[1].trim()) : null };
      break;
    }
    case 'xml': {
      const rawXml = decodeUtf8(handle.bytes);
      assertSafeXmlContent(rawXml);
      fullText = stripHtmlToText(rawXml);
      const rootTag = rawXml.match(/<([A-Za-z_][\w:.-]*)/);
      structure = { rootTag: rootTag ? rootTag[1] : null, xxeChecked: true };
      break;
    }
    case 'docx': {
      const { entries, contents } = await readBoundedZipEntries(
        handle.bytes,
        (name) => name === 'word/document.xml'
      );
      const docXml = contents.get('word/document.xml');
      if (!docXml) {
        throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'DOCX archive missing word/document.xml.', {
          retryable: false,
        });
      }
      fullText = extractXmlTextRuns(decodeUtf8(docXml));
      structure = { archiveEntries: entries.length, extractedEntry: 'word/document.xml' };
      limitations.push('Plain-text extraction from word/document.xml only; styling, comments, and embedded media are omitted.');
      break;
    }
    case 'xlsx': {
      const { entries, contents } = await readBoundedZipEntries(
        handle.bytes,
        (name) => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
      );
      const shared = contents.get('xl/sharedStrings.xml');
      const sharedText = shared ? extractXmlTextRuns(decodeUtf8(shared)) : '';
      const sheets = Array.from(contents.keys()).filter((k) => k.startsWith('xl/worksheets/'));
      fullText = sharedText;
      structure = { archiveEntries: entries.length, sheetCount: sheets.length, sheets };
      limitations.push('Extracts shared string table text and sheet listing; formulas and numeric formatting are not evaluated.');
      break;
    }
    case 'pdf': {
      const res = attemptBasicPdfTextExtraction(handle.bytes);
      fullText = res.text;
      limitations.push(...res.limitations);
      structure = {
        pdfHeaderVerified: true,
        extractedSegments: res.text ? res.text.split(/\s+/).length : 0,
        needsFullPdfLibraryOrOcr: res.text.length === 0,
      };
      break;
    }
  }

  handle.stage = 'processed';
  const lines = fullText ? fullText.split(/\r?\n/) : [];
  const summary: FileProcessingSummary = {
    fileId: handle.fileId,
    safeName: handle.safeName,
    kind: handle.kind,
    stage: handle.stage,
    byteLength: handle.byteLength,
    sha256: handle.sha256,
    extractedTextPreview: fullText.slice(0, 1_500),
    charCount: fullText.length,
    lineCount: lines.length,
    wordCount: countWords(fullText),
    structure,
    limitations,
  };
  return { summary, fullText };
}

export async function compareLocalFiles(
  left: LocalFileHandle,
  right: LocalFileHandle
): Promise<FileCompareResult> {
  if (left.sha256 === right.sha256) {
    return {
      leftFileId: left.fileId,
      rightFileId: right.fileId,
      identical: true,
      leftSha256: left.sha256,
      rightSha256: right.sha256,
      addedLines: 0,
      removedLines: 0,
      unchangedLines: (await processLocalFile(left)).summary.lineCount,
      sampleChanges: [],
    };
  }
  const [lRes, rRes] = await Promise.all([processLocalFile(left), processLocalFile(right)]);
  const leftLines = lRes.fullText.split(/\r?\n/);
  const rightLines = rRes.fullText.split(/\r?\n/);
  const leftSet = new Set(leftLines);
  const rightSet = new Set(rightLines);

  const sampleChanges: Array<{ type: 'added' | 'removed'; line: string }> = [];
  let added = 0;
  let removed = 0;
  let unchanged = 0;

  for (const line of leftLines) {
    if (rightSet.has(line)) unchanged++;
    else {
      removed++;
      if (sampleChanges.length < 25) sampleChanges.push({ type: 'removed', line: line.slice(0, 200) });
    }
  }
  for (const line of rightLines) {
    if (!leftSet.has(line)) {
      added++;
      if (sampleChanges.length < 25) sampleChanges.push({ type: 'added', line: line.slice(0, 200) });
    }
  }
  return {
    leftFileId: left.fileId,
    rightFileId: right.fileId,
    identical: false,
    leftSha256: left.sha256,
    rightSha256: right.sha256,
    addedLines: added,
    removedLines: removed,
    unchangedLines: unchanged,
    sampleChanges,
  };
}
