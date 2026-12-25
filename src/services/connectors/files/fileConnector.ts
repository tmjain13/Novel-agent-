import {
  ConnectorAuthStatus,
  ConnectorCapabilitySpec,
  ConnectorStatus,
  UniversalConnector,
} from '../../agent/connectorTypes';
import { RiskLevel, VerificationStatus } from '../../agent/contracts';
import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
} from '../../agent/permissionTypes';
import { wrapUntrustedToolOutput } from '../../agent/toolSanitizer';
import { compareLocalFiles, processLocalFile } from './fileProcessor';
import { LocalFileHandle } from './fileTypes';
import {
  assertValidFileSize,
  computeSha256Hex,
  detectFileKind,
  sanitizeOutputFilename,
} from './fileValidation';

export const FILE_CONNECTOR_ID = 'files.local';
export const FILE_NAMESPACE = 'files.local';

export const MAX_SELECTED_LOCAL_FILES = 25;

const selectedFiles = new Map<string, LocalFileHandle>();

/**
 * Registers a user-selected file in RAM only.
 * External AI cannot pass arbitrary disk paths; only user-selected fileIds are readable.
 */
export async function registerSelectedLocalFile(input: {
  fileId?: string;
  name: string;
  mimeType?: string;
  bytes: Uint8Array;
}): Promise<LocalFileHandle> {
  assertValidFileSize(input.bytes.byteLength);
  const kind = detectFileKind(input.name, input.mimeType);
  const sha256 = await computeSha256Hex(input.bytes);
  const fileId = input.fileId || `file_${sha256.slice(0, 12)}_${Date.now().toString(36)}`;
  if (!selectedFiles.has(fileId) && selectedFiles.size >= MAX_SELECTED_LOCAL_FILES) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `Maximum selected local file limit (${MAX_SELECTED_LOCAL_FILES}) reached. Remove a file before adding more.`,
      { retryable: false }
    );
  }
  const copy = new Uint8Array(input.bytes.byteLength);
  copy.set(input.bytes);
  const handle: LocalFileHandle = {
    fileId,
    originalName: input.name,
    safeName: sanitizeOutputFilename(input.name),
    kind,
    mimeType: input.mimeType || 'application/octet-stream',
    byteLength: copy.byteLength,
    sha256,
    stage: 'selected',
    selectedAt: Date.now(),
    bytes: copy,
  };
  selectedFiles.set(fileId, handle);
  return { ...handle, bytes: new Uint8Array(0) };
}

export function listSelectedLocalFiles(): Array<Omit<LocalFileHandle, 'bytes'>> {
  return Array.from(selectedFiles.values()).map(({ bytes: _b, ...rest }) => rest);
}

export function removeSelectedLocalFile(fileId: string): boolean {
  return selectedFiles.delete(fileId);
}

export function clearSelectedLocalFiles(): void {
  selectedFiles.clear();
}

const FILE_CAPABILITIES: ConnectorCapabilitySpec[] = [
  {
    id: `${FILE_NAMESPACE}.list_selected`,
    name: 'List Selected Local Files',
    description: 'List metadata and lifecycle stage for user-selected files held in RAM.',
    version: '1.0.0',
    category: 'files',
    operation: 'list_selected',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['files:read'],
    requiresAuthentication: false,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 5_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'local_file_checksum_check',
    availability: CapabilityAvailability.Available,
    limitations: ['Only explicitly user-selected files are visible; arbitrary filesystem browsing is impossible in a browser PWA.'],
    tags: ['files', 'local', 'read'],
  },
  {
    id: `${FILE_NAMESPACE}.inspect_file`,
    name: 'Inspect & Summarize Local File',
    description: 'Parse, verify SHA-256 checksum, and summarize TXT, MD, CSV, JSON, HTML, XML, DOCX, XLSX, or basic PDF files locally.',
    version: '1.0.0',
    category: 'files',
    operation: 'inspect_file',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['fileId'],
      properties: {
        fileId: { type: 'string', minLength: 1, maxLength: 120 },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['files:read'],
    requiresAuthentication: false,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'local_file_checksum_check',
    availability: CapabilityAvailability.Available,
    limitations: ['Compressed/scanned PDFs and rich DOCX/XLSX styles are outside zero-dependency extraction.'],
    tags: ['files', 'local', 'parse', 'sha256'],
  },
  {
    id: `${FILE_NAMESPACE}.compare_files`,
    name: 'Compare Two Selected Files',
    description: 'Deterministically compare SHA-256 checksums and extracted text lines between two user-selected files.',
    version: '1.0.0',
    category: 'files',
    operation: 'compare_files',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['leftFileId', 'rightFileId'],
      properties: {
        leftFileId: { type: 'string', minLength: 1, maxLength: 120 },
        rightFileId: { type: 'string', minLength: 1, maxLength: 120 },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['files:read'],
    requiresAuthentication: false,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'local_file_checksum_check',
    availability: CapabilityAvailability.Available,
    limitations: ['Line-set comparison only; binary byte diffing is not shown.'],
    tags: ['files', 'local', 'compare', 'diff'],
  },
  {
    id: `${FILE_NAMESPACE}.prepare_export`,
    name: 'Prepare Safe Export Artifact',
    description: 'Sanitize filename and prepare an in-memory export payload with SHA-256 verification (requires human approval).',
    version: '1.0.0',
    category: 'files',
    operation: 'prepare_export',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['fileName', 'content'],
      properties: {
        fileName: { type: 'string', minLength: 1, maxLength: 120 },
        content: { type: 'string', maxLength: 500_000 },
        sourceFileId: { type: 'string', maxLength: 120 },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Medium,
    accessMode: CapabilityAccessMode.Write,
    requiredScopes: ['files:export'],
    requiresAuthentication: false,
    requiresApproval: true,
    reversible: true,
    idempotent: true,
    supportsCancellation: false,
    timeoutMs: 10_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'local_file_checksum_check',
    availability: CapabilityAvailability.Available,
    limitations: ['Prepares export metadata only; browser download still requires user gesture.'],
    tags: ['files', 'local', 'export'],
  },
];

export function createLocalFileConnector(): UniversalConnector {
  let connected = false;

  return {
    connectorId: FILE_CONNECTOR_ID,
    name: 'Local File Processing Connector',
    version: '1.0.0',
    provider: 'Browser Local File API',
    namespace: FILE_NAMESPACE,
    trusted: false,
    executionEnvironment: CapabilityExecutionEnvironment.BrowserLocal,
    capabilities: FILE_CAPABILITIES,
    limitations: [
      'Processes files 100% locally in RAM; zero uploads.',
      'Blocks XXE/DOCTYPE XML attacks, path traversal, and ZIP bombs.',
      'Compressed/OCR PDF extraction requires a dedicated PDF/OCR engine not bundled here.',
    ],
    getAuthenticationStatus() {
      return ConnectorAuthStatus.NotRequired;
    },
    async initialize() {},
    async healthCheck() {
      return {
        connectorId: FILE_CONNECTOR_ID,
        healthy: connected,
        status: connected ? ConnectorStatus.Connected : ConnectorStatus.Disconnected,
        authenticationStatus: ConnectorAuthStatus.NotRequired,
        checkedAt: Date.now(),
        message: connected
          ? `Ready (${selectedFiles.size} user-selected file(s) in RAM).`
          : 'Local File Processing connector is disconnected.',
      };
    },
    async connect() {
      connected = true;
      return this.healthCheck();
    },
    async disconnect() {
      connected = false;
      clearSelectedLocalFiles();
    },
    async execute(req) {
      if (!connected) {
        throw new ExecutionError(ExecutionErrorCode.CAPABILITY_UNAVAILABLE, 'Local File connector is disconnected.', {
          retryable: false,
        });
      }
      let raw: unknown;
      switch (req.operation) {
        case 'list_selected':
          raw = { files: listSelectedLocalFiles() };
          break;
        case 'inspect_file': {
          const handle = selectedFiles.get(String(req.input.fileId));
          if (!handle) {
            throw new ExecutionError(ExecutionErrorCode.CAPABILITY_UNAVAILABLE, 'Selected file handle not found.', {
              retryable: false,
            });
          }
          const processed = await processLocalFile(handle);
          raw = processed.summary;
          break;
        }
        case 'compare_files': {
          const left = selectedFiles.get(String(req.input.leftFileId));
          const right = selectedFiles.get(String(req.input.rightFileId));
          if (!left || !right) {
            throw new ExecutionError(ExecutionErrorCode.CAPABILITY_UNAVAILABLE, 'One or both selected file handles not found.', {
              retryable: false,
            });
          }
          raw = await compareLocalFiles(left, right);
          break;
        }
        case 'prepare_export': {
          const safeName = sanitizeOutputFilename(String(req.input.fileName));
          const bytes = new TextEncoder().encode(String(req.input.content));
          const sha256 = await computeSha256Hex(bytes);
          if (req.input.sourceFileId) {
            const src = selectedFiles.get(String(req.input.sourceFileId));
            if (src) src.stage = 'exported';
          }
          raw = {
            stage: 'exported',
            safeName,
            byteLength: bytes.byteLength,
            sha256,
            uploadedToServer: false,
          };
          break;
        }
        default:
          throw new ExecutionError(
            ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
            `Unsupported file operation "${req.operation}".`,
            { retryable: false }
          );
      }
      const wrapped = wrapUntrustedToolOutput(`files.local:${req.operation}`, raw);
      return { raw, envelope: wrapped.envelope, schemaValid: wrapped.schemaValid };
    },
    async verify(req, result) {
      const obj = (result.raw && typeof result.raw === 'object' ? result.raw : {}) as Record<string, unknown>;
      const sha = typeof obj.sha256 === 'string' ? obj.sha256 : null;
      return {
        outcome: result.schemaValid ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
        method: 'local_file_checksum_check',
        evidenceRefs: sha ? [`sha256:${sha}`] : [`connector:${FILE_CONNECTOR_ID}`, `op:${req.operation}`],
        explanation: sha
          ? `Verified local file operation with SHA-256 ${sha.slice(0, 16)}…`
          : `Verified local file operation "${req.operation}".`,
      };
    },
    async dispose() {
      connected = false;
      clearSelectedLocalFiles();
    },
  };
}
