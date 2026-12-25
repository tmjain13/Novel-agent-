export type SupportedFileKind =
  | 'txt'
  | 'md'
  | 'csv'
  | 'json'
  | 'html'
  | 'xml'
  | 'docx'
  | 'xlsx'
  | 'pdf';

export type LocalFileLifecycleStage = 'selected' | 'read' | 'processed' | 'exported';

export interface LocalFileHandle {
  fileId: string;
  originalName: string;
  safeName: string;
  kind: SupportedFileKind;
  mimeType: string;
  byteLength: number;
  sha256: string;
  stage: LocalFileLifecycleStage;
  selectedAt: number;
  bytes: Uint8Array;
}

export interface FileProcessingSummary {
  fileId: string;
  safeName: string;
  kind: SupportedFileKind;
  stage: LocalFileLifecycleStage;
  byteLength: number;
  sha256: string;
  extractedTextPreview: string;
  charCount: number;
  lineCount: number;
  wordCount: number;
  structure: Record<string, unknown>;
  limitations: string[];
}

export interface FileCompareResult {
  leftFileId: string;
  rightFileId: string;
  identical: boolean;
  leftSha256: string;
  rightSha256: string;
  addedLines: number;
  removedLines: number;
  unchangedLines: number;
  sampleChanges: Array<{ type: 'added' | 'removed'; line: string }>;
}
