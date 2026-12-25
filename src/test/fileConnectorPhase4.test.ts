import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearSelectedLocalFiles,
  createLocalFileConnector,
  registerSelectedLocalFile,
} from '../services/connectors/files/fileConnector';
import { sanitizeOutputFilename } from '../services/connectors/files/fileValidation';
import { PermissionTier, RiskLevel, VerificationStatus } from '../services/agent/contracts';
import { ExecutionErrorCode } from '../services/agent/executionErrors';
import { PermissionDecisionOutcome, POLICY_VERSION } from '../services/agent/permissionTypes';

function perm() {
  return {
    decision: PermissionDecisionOutcome.Allow,
    reason: 'test',
    matchedGrant: null,
    requiredPermission: PermissionTier.Read,
    requestedCapability: 'files.local.test',
    riskLevel: RiskLevel.Low,
    expiresAt: Date.now() + 60_000,
    approvalReference: null,
    policyVersion: POLICY_VERSION,
  };
}

/** Builds a minimal stored (method 0) ZIP archive containing one file entry. */
function buildStoredZip(fileName: string, contentBytes: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(fileName);
  const localSize = 30 + nameBytes.length + contentBytes.length;
  const cdSize = 46 + nameBytes.length;
  const total = localSize + cdSize + 22;
  const buf = new Uint8Array(total);
  const v = new DataView(buf.buffer);

  // Local file header
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 20, true);
  v.setUint16(8, 0, true); // stored
  v.setUint32(18, contentBytes.length, true);
  v.setUint32(22, contentBytes.length, true);
  v.setUint16(26, nameBytes.length, true);
  buf.set(nameBytes, 30);
  buf.set(contentBytes, 30 + nameBytes.length);

  // Central directory header
  const cdOff = localSize;
  v.setUint32(cdOff, 0x02014b50, true);
  v.setUint16(cdOff + 4, 20, true);
  v.setUint16(cdOff + 6, 20, true);
  v.setUint16(cdOff + 10, 0, true);
  v.setUint32(cdOff + 20, contentBytes.length, true);
  v.setUint32(cdOff + 24, contentBytes.length, true);
  v.setUint16(cdOff + 28, nameBytes.length, true);
  v.setUint32(cdOff + 42, 0, true);
  buf.set(nameBytes, cdOff + 46);

  // EOCD
  const eocdOff = cdOff + cdSize;
  v.setUint32(eocdOff, 0x06054b50, true);
  v.setUint16(eocdOff + 8, 1, true);
  v.setUint16(eocdOff + 10, 1, true);
  v.setUint32(eocdOff + 12, cdSize, true);
  v.setUint32(eocdOff + 16, cdOff, true);
  return buf;
}

describe('Phase 4 — Local File Processing Connector', () => {
  beforeEach(() => {
    clearSelectedLocalFiles();
  });

  it('sanitizes filenames and processes Markdown, CSV, JSON, and HTML safely', async () => {
    expect(sanitizeOutputFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeOutputFilename('bad<>name?.txt')).toBe('bad__name_.txt');

    const conn = createLocalFileConnector();
    await conn.connect();
    const md = await registerSelectedLocalFile({
      name: 'chapter1.md',
      bytes: new TextEncoder().encode('# Chapter 1\n\nOnce upon a time in Novaka.'),
    });
    expect(md.stage).toBe('selected');

    const ctrl = new AbortController();
    const res = await conn.execute({
      taskId: 't1',
      stepId: 's1',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'files.local.inspect_file',
      operation: 'inspect_file',
      resource: `file:${md.fileId}`,
      input: { fileId: md.fileId },
      permissionDecision: perm(),
      signal: ctrl.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k1',
    });
    const summary = res.raw as { stage: string; sha256: string; wordCount: number; structure: { headings: string[] } };
    expect(summary.stage).toBe('processed');
    expect(summary.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(summary.structure.headings).toEqual(['# Chapter 1']);

    const ver = await conn.verify!(
      {
        taskId: 't1',
        stepId: 's1',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'files.local.inspect_file',
        operation: 'inspect_file',
        resource: `file:${md.fileId}`,
        input: {},
        permissionDecision: perm(),
        signal: ctrl.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k1',
      },
      res
    );
    expect(ver.outcome).toBe(VerificationStatus.Completed);
  });

  it('blocks XXE/DOCTYPE XML payloads and ZIP path traversal', async () => {
    const conn = createLocalFileConnector();
    await conn.connect();
    const ctrl = new AbortController();

    const evilXml = await registerSelectedLocalFile({
      name: 'xxe.xml',
      bytes: new TextEncoder().encode('<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><foo>&xxe;</foo>'),
    });
    await expect(
      conn.execute({
        taskId: 't1',
        stepId: 's1',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'files.local.inspect_file',
        operation: 'inspect_file',
        resource: 'file',
        input: { fileId: evilXml.fileId },
        permissionDecision: perm(),
        signal: ctrl.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k1',
      })
    ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

    const traversalZip = buildStoredZip('../evil.xml', new TextEncoder().encode('<x/>'));
    const badDocx = await registerSelectedLocalFile({ name: 'bad.docx', bytes: traversalZip });
    await expect(
      conn.execute({
        taskId: 't1',
        stepId: 's2',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'files.local.inspect_file',
        operation: 'inspect_file',
        resource: 'file',
        input: { fileId: badDocx.fileId },
        permissionDecision: perm(),
        signal: ctrl.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k2',
      })
    ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });
  });

  it('extracts text from minimal stored DOCX and reports honest PDF limitations', async () => {
    const conn = createLocalFileConnector();
    await conn.connect();
    const ctrl = new AbortController();

    const docXml = new TextEncoder().encode('<w:document><w:body><w:p><w:r><w:t>Hello DOCX World</w:t></w:r></w:p></w:body></w:document>');
    const docx = await registerSelectedLocalFile({
      name: 'sample.docx',
      bytes: buildStoredZip('word/document.xml', docXml),
    });
    const docxRes = await conn.execute({
      taskId: 't1',
      stepId: 's1',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'files.local.inspect_file',
      operation: 'inspect_file',
      resource: 'file',
      input: { fileId: docx.fileId },
      permissionDecision: perm(),
      signal: ctrl.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k1',
    });
    expect((docxRes.raw as { extractedTextPreview: string }).extractedTextPreview).toContain('Hello DOCX World');

    const pdf = await registerSelectedLocalFile({
      name: 'note.pdf',
      bytes: new TextEncoder().encode('%PDF-1.4\nBT /F1 12 Tf (Novel Agent Draft) Tj ET\n%%EOF'),
    });
    const pdfRes = await conn.execute({
      taskId: 't1',
      stepId: 's2',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'files.local.inspect_file',
      operation: 'inspect_file',
      resource: 'file',
      input: { fileId: pdf.fileId },
      permissionDecision: perm(),
      signal: ctrl.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k2',
    });
    const pdfSummary = pdfRes.raw as { extractedTextPreview: string; limitations: string[] };
    expect(pdfSummary.extractedTextPreview).toContain('Novel Agent Draft');
    expect(pdfSummary.limitations.some((l) => /OCR|FlateDecode/i.test(l))).toBe(true);
  });

  it('compares two files deterministically and rejects oversized files', async () => {
    const conn = createLocalFileConnector();
    await conn.connect();
    const ctrl = new AbortController();

    const f1 = await registerSelectedLocalFile({ name: 'a.txt', bytes: new TextEncoder().encode('line1\nline2') });
    const f2 = await registerSelectedLocalFile({ name: 'b.txt', bytes: new TextEncoder().encode('line1\nline3') });
    const cmp = await conn.execute({
      taskId: 't1',
      stepId: 's1',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'files.local.compare_files',
      operation: 'compare_files',
      resource: 'file',
      input: { leftFileId: f1.fileId, rightFileId: f2.fileId },
      permissionDecision: perm(),
      signal: ctrl.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k1',
    });
    const result = cmp.raw as { identical: boolean; addedLines: number; removedLines: number; unchangedLines: number };
    expect(result.identical).toBe(false);
    expect(result.addedLines).toBe(1);
    expect(result.removedLines).toBe(1);
    expect(result.unchangedLines).toBe(1);

    await expect(
      registerSelectedLocalFile({ name: 'huge.txt', bytes: new Uint8Array(11 * 1024 * 1024) })
    ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });
  });
});
