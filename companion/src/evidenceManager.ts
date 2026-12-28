import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CompanionSecurityError, sanitizeFileName, sanitizeText, sha256Hex } from './security.ts';
import {
  BrowserEvidenceRecord,
  DownloadArtifactRecord,
  ScreenshotArtifactRecord,
} from './types.ts';

/**
 * Stores bounded, sanitized execution evidence, screenshots, and isolated downloads.
 * Never persists cookies, saved passwords, tokens, or unredacted sensitive field values.
 */
export class EvidenceManager {
  private readonly evidenceBySession = new Map<string, BrowserEvidenceRecord[]>();
  private readonly screenshots = new Map<string, ScreenshotArtifactRecord>();
  private readonly downloads = new Map<string, DownloadArtifactRecord>();
  private readonly maxEvidencePerSession: number;
  private readonly maxScreenshotBytes: number;
  private readonly maxDownloadBytes: number;
  private readonly downloadRootDir: string;

  constructor(options: {
    maxEvidencePerSession: number;
    maxScreenshotBytes: number;
    maxDownloadBytes: number;
    downloadRootDir?: string;
  }) {
    this.maxEvidencePerSession = options.maxEvidencePerSession;
    this.maxScreenshotBytes = options.maxScreenshotBytes;
    this.maxDownloadBytes = options.maxDownloadBytes;
    this.downloadRootDir = options.downloadRootDir ?? path.join(os.tmpdir(), 'novel-agent-companion-downloads');
  }

  createActionId(): string {
    return `act_${crypto.randomBytes(6).toString('hex')}`;
  }

  recordEvidence(record: BrowserEvidenceRecord): BrowserEvidenceRecord {
    const safeRecord: BrowserEvidenceRecord = {
      ...record,
      targetDescription: sanitizeText(record.targetDescription, 500).text,
      beforeState: record.beforeState ? sanitizeText(record.beforeState, 500).text : null,
      afterState: record.afterState ? sanitizeText(record.afterState, 500).text : null,
      verificationSummary: sanitizeText(record.verificationSummary, 600).text,
    };
    const list = this.evidenceBySession.get(record.sessionId) ?? [];
    list.push(safeRecord);
    if (list.length > this.maxEvidencePerSession) {
      list.splice(0, list.length - this.maxEvidencePerSession);
    }
    this.evidenceBySession.set(record.sessionId, list);
    return safeRecord;
  }

  listEvidence(sessionId: string): BrowserEvidenceRecord[] {
    return [...(this.evidenceBySession.get(sessionId) ?? [])];
  }

  storeScreenshot(sessionId: string, pngBytes: Buffer): ScreenshotArtifactRecord {
    if (pngBytes.byteLength > this.maxScreenshotBytes) {
      throw new CompanionSecurityError(
        'SCREENSHOT_TOO_LARGE',
        `Screenshot size (${pngBytes.byteLength} bytes) exceeds limit (${this.maxScreenshotBytes} bytes).`,
        413
      );
    }
    const artifactId = `shot_${crypto.randomBytes(8).toString('hex')}`;
    const record: ScreenshotArtifactRecord = {
      artifactId,
      sessionId,
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      sha256: sha256Hex(pngBytes),
      base64Png: pngBytes.toString('base64'),
      capturedAt: Date.now(),
    };
    // Keep bounded screenshot count in RAM (max 20)
    if (this.screenshots.size >= 20) {
      const oldest = this.screenshots.keys().next().value;
      if (oldest !== undefined) this.screenshots.delete(oldest);
    }
    this.screenshots.set(artifactId, record);
    return record;
  }

  getSessionDownloadDir(sessionId: string): string {
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeSession) {
      throw new CompanionSecurityError('INVALID_SESSION_ID', 'Session identifier contains no valid characters.', 400);
    }
    const rootDir = path.resolve(this.downloadRootDir);
    const resolvedDir = path.resolve(rootDir, safeSession);
    if (!resolvedDir.startsWith(rootDir + path.sep)) {
      throw new CompanionSecurityError('PATH_CONFINEMENT_VIOLATION', 'Resolved session download path escapes root directory.', 403);
    }
    return resolvedDir;
  }

  async storeIsolatedDownload(input: {
    sessionId: string;
    origin: string;
    suggestedFileName: string;
    sourceTempPath: string;
  }): Promise<DownloadArtifactRecord> {
    const stat = await fs.stat(input.sourceTempPath);
    if (stat.size > this.maxDownloadBytes) {
      await fs.unlink(input.sourceTempPath).catch(() => {});
      throw new CompanionSecurityError(
        'DOWNLOAD_TOO_LARGE',
        `Download size (${stat.size} bytes) exceeds limit (${this.maxDownloadBytes} bytes).`,
        413
      );
    }
    const bytes = await fs.readFile(input.sourceTempPath);
    const sha256 = sha256Hex(bytes);
    const downloadId = `dl_${crypto.randomBytes(8).toString('hex')}`;
    const safeFileName = sanitizeFileName(input.suggestedFileName, 'download.bin');
    const dir = this.getSessionDownloadDir(input.sessionId);
    await fs.mkdir(dir, { recursive: true });
    const isolatedPath = path.resolve(dir, `${downloadId}_${safeFileName}`);
    if (!isolatedPath.startsWith(dir + path.sep)) {
      throw new CompanionSecurityError('PATH_CONFINEMENT_VIOLATION', 'Isolated download path escapes session directory.', 403);
    }
    await fs.writeFile(isolatedPath, bytes);

    const record: DownloadArtifactRecord = {
      downloadId,
      sessionId: input.sessionId,
      safeFileName,
      suggestedFileName: sanitizeText(input.suggestedFileName, 200).text,
      origin: input.origin,
      byteLength: bytes.byteLength,
      sha256,
      isolatedPath,
      downloadedAt: Date.now(),
      requiresUserApprovalToExport: true,
    };
    this.downloads.set(downloadId, record);
    return record;
  }

  listDownloads(sessionId: string): DownloadArtifactRecord[] {
    return Array.from(this.downloads.values()).filter((d) => d.sessionId === sessionId);
  }

  async cleanupSession(sessionId: string): Promise<void> {
    this.evidenceBySession.delete(sessionId);
    for (const [id, shot] of this.screenshots.entries()) {
      if (shot.sessionId === sessionId) this.screenshots.delete(id);
    }
    for (const [id, dl] of this.downloads.entries()) {
      if (dl.sessionId === sessionId) this.downloads.delete(id);
    }
    const dir = this.getSessionDownloadDir(sessionId);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  async cleanupAll(): Promise<void> {
    this.evidenceBySession.clear();
    this.screenshots.clear();
    this.downloads.clear();
    await fs.rm(this.downloadRootDir, { recursive: true, force: true }).catch(() => {});
  }
}
