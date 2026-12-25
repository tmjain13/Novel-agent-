import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApprovalService,
  createHumanApprovalContext,
  HumanApprovalProof,
} from '../services/agent/approvalService';
import { CapabilityRegistry } from '../services/agent/capabilityRegistry';
import { ConnectorRegistry } from '../services/agent/connectorRegistry';
import {
  ConnectorAuthStatus,
  ConnectorStatus,
  UniversalConnector,
} from '../services/agent/connectorTypes';
import { RiskLevel, VerificationStatus } from '../services/agent/contracts';
import { ExecutionErrorCode } from '../services/agent/executionErrors';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
  PermissionLevel,
} from '../services/agent/permissionTypes';
import { ApprovalReferenceRecord, TaskStore } from '../services/agent/taskStore';
import { assertReadOnlyD1Sql } from '../services/connectors/cloudflare/cloudflareClient';
import {
  clearSelectedLocalFiles,
  MAX_SELECTED_LOCAL_FILES,
  registerSelectedLocalFile,
} from '../services/connectors/files/fileConnector';
import {
  processLocalFile,
  readBoundedZipEntries,
} from '../services/connectors/files/fileProcessor';
import { sanitizeOutputFilename } from '../services/connectors/files/fileValidation';
import { GitHubApiClient } from '../services/connectors/github/githubClient';
import { importOpenApiJsonSpec } from '../services/connectors/openapi/openApiImporter';
import {
  clearRestConnectorSecret,
  createRestOpenApiConnector,
} from '../services/connectors/openapi/restConnector';
import {
  redactSecret,
  safeConnectorFetch,
  validateExternalUrl,
} from '../services/connectors/shared/networkSecurity';
import { LocalBridgeService } from '../services/mcp/localBridge';
import { FORBIDDEN_MCP_OPERATIONS, TaskMCPBridge } from '../services/mcp/taskMcpBridge';

function createMemoryLocalStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  };
}

function createInMemoryTaskStore(): TaskStore {
  const approvals = new Map<string, ApprovalReferenceRecord>();
  return {
    saveApprovalRef: async (rec: ApprovalReferenceRecord) => {
      approvals.set(rec.approvalId, { ...rec });
    },
    getApprovalRef: async (id: string) => {
      const r = approvals.get(id);
      return r ? { ...r } : null;
    },
    listTaskApprovalRefs: async (taskId: string) =>
      Array.from(approvals.values())
        .filter((r) => r.taskId === taskId)
        .map((r) => ({ ...r })),
    updateApprovalRef: async (id: string, patch: Partial<ApprovalReferenceRecord>) => {
      // Introduce an async yield to surface TOCTOU races if no mutex exists
      await new Promise((resolve) => setTimeout(resolve, 15));
      const existing = approvals.get(id);
      if (!existing) throw new Error('missing approval');
      const next = { ...existing, ...patch };
      approvals.set(id, next);
      return { ...next };
    },
  } as unknown as TaskStore;
}

function makeFakeAuditLog() {
  return {
    record: vi.fn(async () => ({})),
  } as any;
}

function buildMinimalZip(entries: Array<{ name: string; data: Uint8Array; method?: number; declaredUncompSize?: number; compSizeOverride?: number }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const local = new Uint8Array(30 + nameBytes.length + e.data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, e.method ?? 0, true);
    lv.setUint32(18, e.compSizeOverride ?? e.data.length, true);
    lv.setUint32(22, e.declaredUncompSize ?? e.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(e.data, 30 + nameBytes.length);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, e.method ?? 0, true);
    cv.setUint32(20, e.compSizeOverride ?? e.data.length, true);
    cv.setUint32(24, e.declaredUncompSize ?? e.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    localParts.push(local);
    cdParts.push(cd);
    offset += local.length;
  }

  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...cdParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe('Phase 4.1 — Adversarial Security & Integration Regression Suite', () => {
  beforeEach(() => {
    clearSelectedLocalFiles();
    if (typeof globalThis.localStorage === 'undefined') {
      (globalThis as any).localStorage = createMemoryLocalStorage();
    } else {
      globalThis.localStorage.clear();
    }
  });

  describe('1. Network Security & SSRF Protection', () => {
    it('blocks WHATWG-normalized hex IPv4-mapped IPv6, zone IDs, obfuscated IPs, HTTP, and embedded creds', () => {
      const blocked = [
        'https://[::ffff:127.0.0.1]/',
        'https://[::ffff:169.254.169.254]/latest/meta-data/',
        'https://[0:0:0:0:0:ffff:10.0.0.1]/',
        'https://[::ffff:c0a8:101]/',
        'https://[fe80::1%25eth0]/',
        'https://[::1]/',
        'https://localhost/admin',
        'http://example.com/',
        'https://2130706433/',
        'https://0177.0.0.1/',
        'https://user:pass@example.com/',
      ];
      for (const url of blocked) {
        expect(() => validateExternalUrl(url), `expected blocked: ${url}`).toThrow();
      }
      expect(validateExternalUrl('https://example.com/path').hostname).toBe('example.com');
    });

    it('blocks HTTPS->HTTP downgrade, public->private redirect, and redirect loops', async () => {
      const downgradeFetch = async () =>
        new Response(null, { status: 302, headers: { location: 'http://example.com/insecure' } });
      await expect(
        safeConnectorFetch('https://example.com/start', { fetchImpl: downgradeFetch as typeof fetch })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

      const ssrfRedirectFetch = async () =>
        new Response(null, { status: 302, headers: { location: 'https://[::ffff:169.254.169.254]/meta' } });
      await expect(
        safeConnectorFetch('https://example.com/start', { fetchImpl: ssrfRedirectFetch as typeof fetch })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

      const loopFetch = async () =>
        new Response(null, { status: 302, headers: { location: 'https://example.com/loop' } });
      await expect(
        safeConnectorFetch('https://example.com/loop', {
          maxRedirects: 2,
          fetchImpl: loopFetch as typeof fetch,
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });
    });

    it('strips sensitive auth headers on cross-origin redirect when explicitly allowed', async () => {
      const seenHeaders: Array<Record<string, string>> = [];
      const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
        seenHeaders.push({ ...(init?.headers as Record<string, string>) });
        if (String(input).startsWith('https://origin-a.example')) {
          return new Response(null, { status: 302, headers: { location: 'https://origin-b.example/target' } });
        }
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      };
      const res = await safeConnectorFetch('https://origin-a.example/start', {
        allowCrossOriginRedirect: true,
        headers: {
          Authorization: 'Bearer super_secret_token_123',
          'X-API-Key': 'secret_api_key_456',
          Cookie: 'sid=abc',
          Accept: 'text/plain',
        },
        fetchImpl: fetchMock as typeof fetch,
      });
      expect(res.status).toBe(200);
      expect(seenHeaders).toHaveLength(2);
      expect(seenHeaders[1].Authorization).toBeUndefined();
      expect(seenHeaders[1]['X-API-Key']).toBeUndefined();
      expect(seenHeaders[1].Cookie).toBeUndefined();
      expect(seenHeaders[1].Accept).toBe('text/plain');
    });

    it('enforces byte limit on chunked responses without Content-Length and redacts tokens', async () => {
      const bigChunk = new Uint8Array(2048).fill(65);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bigChunk);
          controller.close();
        },
      });
      const fetchMock = async () => new Response(stream, { status: 200 });
      await expect(
        safeConnectorFetch('https://example.com/big', {
          maxResponseBytes: 1024,
          fetchImpl: fetchMock as typeof fetch,
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });

      expect(redactSecret('leak: tok_supersecret_999', 'tok_supersecret_999')).toBe('leak: [REDACTED]');
    });
  });

  describe('2. Approval Concurrency & Substitution Resistance', () => {
    it('prevents concurrent TOCTOU double-consumption and rejects substitutions', async () => {
      let now = 1_000_000;
      const store = createInMemoryTaskStore();
      const service = new ApprovalService({ store, audit: makeFakeAuditLog(), now: () => now });
      const binding = {
        userId: 'user_1',
        clientId: 'client_a',
        sessionId: 'sess_1',
        taskId: 'task_1',
        stepId: 'step_1',
        connectorId: 'github.repo',
        capabilityId: 'github.repo.update_file',
        action: 'update_file',
        resource: 'repo:tmjain13/Novel-agent-',
        input: { branch: 'feat/test', path: 'README.md' },
      };

      const req = await service.createApprovalRequest({
        binding,
        riskLevel: RiskLevel.High,
        reversible: false,
        consequences: 'Writes a file to a feature branch.',
        ttlMs: 60_000,
      });

      const humanCtx = createHumanApprovalContext('user_1');
      const { proof } = await service.acceptApproval(req.approvalId, humanCtx);

      // Forged proof rejected
      await expect(
        service.validateApprovalForExecution(req.approvalId, binding, {} as HumanApprovalProof)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Cross-client rejected
      await expect(
        service.validateApprovalForExecution(req.approvalId, { ...binding, clientId: 'client_b' }, proof)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

      // Cross-user rejected
      await expect(
        service.validateApprovalForExecution(req.approvalId, { ...binding, userId: 'user_2' }, proof)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

      // Resource substitution rejected
      await expect(
        service.validateApprovalForExecution(req.approvalId, { ...binding, resource: 'repo:other/repo' }, proof)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Argument substitution rejected
      await expect(
        service.validateApprovalForExecution(
          req.approvalId,
          { ...binding, input: { branch: 'main', path: 'README.md' } },
          proof
        )
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Capability substitution rejected
      await expect(
        service.validateApprovalForExecution(
          req.approvalId,
          { ...binding, capabilityId: 'github.repo.create_pull_request' },
          proof
        )
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Concurrent double-consume race: exactly ONE must succeed
      const [r1, r2] = await Promise.allSettled([
        service.consumeApproval(req.approvalId, binding, proof),
        service.consumeApproval(req.approvalId, binding, proof),
      ]);
      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // Expired approval rejected
      const req2 = await service.createApprovalRequest({
        binding: { ...binding, stepId: 'step_2' },
        riskLevel: RiskLevel.High,
        reversible: false,
        consequences: 'Expiry test.',
        ttlMs: 30_000,
      });
      const { proof: proof2 } = await service.acceptApproval(req2.approvalId, humanCtx);
      now += 60_000;
      await expect(
        service.validateApprovalForExecution(req2.approvalId, { ...binding, stepId: 'step_2' }, proof2)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_EXPIRED });
    });
  });

  describe('3. Cloudflare D1 Read-Only SQL Enforcement', () => {
    it('blocks mutating parenthesized PRAGMAs and CTE writes while allowing safe inspection queries', () => {
      expect(() => assertReadOnlyD1Sql('PRAGMA writable_schema(1)')).toThrow();
      expect(() => assertReadOnlyD1Sql('PRAGMA foreign_keys(0)')).toThrow();
      expect(() => assertReadOnlyD1Sql('PRAGMA journal_mode(OFF)')).toThrow();
      expect(() => assertReadOnlyD1Sql('PRAGMA key=secret')).toThrow();
      expect(() => assertReadOnlyD1Sql('WITH x AS (SELECT 1) DELETE FROM books')).toThrow();
      expect(assertReadOnlyD1Sql('PRAGMA table_info(books)')).toBe('PRAGMA table_info(books)');
      expect(assertReadOnlyD1Sql('SELECT id FROM books LIMIT 10;')).toBe('SELECT id FROM books LIMIT 10');
    });
  });

  describe('4. GitHub Write Protection', () => {
    it('blocks case/whitespace/refs-prefixed main/master writes, non-hex SHAs, and unsafe PR branches', async () => {
      const client = new GitHubApiClient({
        allowedRepos: ['tmjain13/Novel-agent-'],
        fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
      });
      const token = 'ghp_test_token_123456';

      for (const badBranch of ['MAIN', 'refs/heads/main', 'refs/heads/master', 'Refs/Heads/MASTER']) {
        await expect(
          client.updateFile(token, {
            owner: 'tmjain13',
            repo: 'Novel-agent-',
            path: 'docs/a.md',
            message: 'blocked',
            content: 'hi',
            branch: badBranch,
            expectedSha: '0123456789abcdef',
          }),
          `expected blocked branch: ${badBranch}`
        ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });
      }
      await expect(
        client.updateFile(token, {
          owner: 'tmjain13',
          repo: 'Novel-agent-',
          path: 'docs/a.md',
          message: 'blocked whitespace branch',
          content: 'hi',
          branch: ' main ',
          expectedSha: '0123456789abcdef',
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });

      await expect(
        client.updateFile(token, {
          owner: 'tmjain13',
          repo: 'Novel-agent-',
          path: 'docs/a.md',
          message: 'bad sha',
          content: 'hi',
          branch: 'feat/safe',
          expectedSha: 'not-a-hex-sha!!',
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });

      await expect(
        client.createPullRequest(token, {
          owner: 'tmjain13',
          repo: 'Novel-agent-',
          title: 'Bad PR',
          body: '',
          head: 'feat/../bad',
          base: 'main',
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });

      await expect(
        client.createPullRequest(token, {
          owner: 'tmjain13',
          repo: 'Novel-agent-',
          title: 'Bad PR space',
          body: '',
          head: 'feat/has space',
          base: 'main',
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });
    });
  });

  describe('5. OpenAPI Adversarial Validation', () => {
    it('rejects query/hash/template server URLs, unsafe custom headers, encoded path traversal, and external $ref', () => {
      for (const badServer of [
        'https://api.example.com/v1?key=1',
        'https://api.example.com/v1#frag',
        'https://{env}.example.com/v1',
      ]) {
        const spec = JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Test', version: '1.0.0' },
          servers: [{ url: badServer }],
          paths: { '/items': { get: { operationId: 'listItems', responses: { '200': { description: 'ok' } } } } },
        });
        expect(() => importOpenApiJsonSpec(spec), `expected rejected server: ${badServer}`).toThrow();
      }

      const validSpec = importOpenApiJsonSpec(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Books', version: '1.0.0' },
          servers: [{ url: 'https://api.example.com/v1' }],
          paths: {
            '/books/{id}': {
              get: {
                operationId: 'getBook',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                responses: { '200': { description: 'ok' } },
              },
            },
          },
        })
      );

      // Eager header validation at connector creation
      for (const badHeader of ['Host', 'Cookie']) {
        expect(() =>
          createRestOpenApiConnector({
            spec: validSpec,
            auth: { type: 'apiKeyHeader', headerName: badHeader },
          })
        ).toThrow();
      }

      // Encoded traversal & unresolved placeholder
      const conn = createRestOpenApiConnector({
        spec: validSpec,
        auth: { type: 'none' },
        fetchImpl: (async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      });
      return conn.connect().then(async () => {
        for (const badId of ['%2e%2e', 'a%2fb', 'a%5cb', 'a\0b', '.']) {
          await expect(
            conn.execute({
              taskId: 't',
              stepId: 's',
              userId: 'u',
              clientId: 'c',
              capabilityId: validSpec.operations[0].capabilityId,
              operation: 'getBook',
              resource: 'api:books',
              input: { id: badId },
              permissionDecision: {} as any,
              signal: new AbortController().signal,
              timeoutMs: 5000,
              idempotencyKey: 'k',
            }),
            `expected rejected id: ${badId}`
          ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });
        }
        await expect(
          conn.execute({
            taskId: 't',
            stepId: 's',
            userId: 'u',
            clientId: 'c',
            capabilityId: validSpec.operations[0].capabilityId,
            operation: 'getBook',
            resource: 'api:books',
            input: {},
            permissionDecision: {} as any,
            signal: new AbortController().signal,
            timeoutMs: 5000,
            idempotencyKey: 'k',
          })
        ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });
        clearRestConnectorSecret(conn.connectorId);
      });
    });

    it('rejects external $ref in OpenAPI specs', () => {
      const spec = JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'ExtRef', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/x': {
            get: {
              operationId: 'op',
              parameters: [{ $ref: 'https://evil.example/schema.json' }],
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      });
      expect(() => importOpenApiJsonSpec(spec)).toThrow();
    });
  });

  describe('6. File Processing Adversarial Checks', () => {
    it('warns on CSV formula injection prefixes without flagging plain negative numbers', async () => {
      const csv = 'name,formula,amount\nalice,=CMD|calc!A0,-42.5\nbob,+SUM(1,2),@NOW()\ncarol,-1+1,10\n';
      const handle = await registerSelectedLocalFile({
        name: 'sheet.csv',
        bytes: new TextEncoder().encode(csv),
      });
      const processed = await processLocalFile({
        ...handle,
        bytes: new TextEncoder().encode(csv),
      });
      expect((processed.summary.structure as any).formulaInjectionCells).toBe(4);
      expect(processed.summary.limitations.some((l) => l.includes('formula prefixes'))).toBe(true);
    });

    it('strips HTML scripts, blocks XML XXE, sanitizes Unicode filenames, and surfaces honest PDF caveats', async () => {
      const htmlBytes = new TextEncoder().encode('<html><head><title>Hi</title><script>alert(1)</script></head><body>Hello</body></html>');
      const h = await registerSelectedLocalFile({ name: 'a.html', bytes: htmlBytes });
      const hRes = await processLocalFile({ ...h, bytes: htmlBytes });
      expect(hRes.fullText).toContain('Hello');
      expect(hRes.fullText).not.toContain('alert(1)');

      const xmlBytes = new TextEncoder().encode('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>');
      const x = await registerSelectedLocalFile({ name: 'evil.xml', bytes: xmlBytes });
      await expect(processLocalFile({ ...x, bytes: xmlBytes })).rejects.toMatchObject({
        code: ExecutionErrorCode.PERMISSION_REQUIRED,
      });

      expect(sanitizeOutputFilename('../../उपन्यास:अध्याय?.txt')).toBe('उपन्यास_अध्याय_.txt');

      const badJsonBytes = new TextEncoder().encode('{broken');
      const j = await registerSelectedLocalFile({ name: 'bad.json', bytes: badJsonBytes });
      await expect(processLocalFile({ ...j, bytes: badJsonBytes })).rejects.toThrow();

      const emptyBytes = new Uint8Array(0);
      const em = await registerSelectedLocalFile({ name: 'empty.txt', bytes: emptyBytes });
      const emRes = await processLocalFile({ ...em, bytes: emptyBytes });
      expect(emRes.summary.charCount).toBe(0);

      const pdfBytes = new TextEncoder().encode('%PDF-1.7\n%compressed stream only');
      const p = await registerSelectedLocalFile({ name: 'scan.pdf', bytes: pdfBytes });
      const pRes = await processLocalFile({ ...p, bytes: pdfBytes });
      expect((pRes.summary.structure as any).needsFullPdfLibraryOrOcr).toBe(true);
      expect(pRes.summary.limitations.some((l) => l.includes('FlateDecode'))).toBe(true);
    });

    it('blocks ZIP path traversal, excessive expansion ratios, and enforces 25-file RAM cap', async () => {
      const travZip = buildMinimalZip([
        { name: '../evil.txt', data: new TextEncoder().encode('x') },
      ]);
      await expect(readBoundedZipEntries(travZip, () => true)).rejects.toMatchObject({
        code: ExecutionErrorCode.PERMISSION_REQUIRED,
      });

      const bombZip = buildMinimalZip([
        {
          name: 'word/document.xml',
          data: new Uint8Array(10),
          compSizeOverride: 10,
          declaredUncompSize: 1000,
        },
      ]);
      await expect(readBoundedZipEntries(bombZip, () => true)).rejects.toMatchObject({
        code: ExecutionErrorCode.PERMISSION_REQUIRED,
      });

      for (let i = 0; i < MAX_SELECTED_LOCAL_FILES; i++) {
        await registerSelectedLocalFile({
          fileId: `cap_${i}`,
          name: `f${i}.txt`,
          bytes: new TextEncoder().encode(`content ${i}`),
        });
      }
      await expect(
        registerSelectedLocalFile({
          fileId: 'cap_overflow',
          name: 'overflow.txt',
          bytes: new TextEncoder().encode('too many'),
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });
    });
  });

  describe('7. TaskMCPBridge Hardening', () => {
    it('blocks disconnect on trusted novel.local, deduplicates idempotencyKey, rejects token args, and blocks forbidden ops', async () => {
      LocalBridgeService.saveConfig({ ...LocalBridgeService.getConfig(), enabled: true });
      const session = LocalBridgeService.createSession('client_audit', 'read-write', ['*']);
      const token = session.token;

      const capRegistry = new CapabilityRegistry();
      const connRegistry = new ConnectorRegistry({ capabilityRegistry: capRegistry });
      const trustedLocal: UniversalConnector = {
        connectorId: 'novel.local',
        name: 'Novel Local',
        version: '1.0.0',
        provider: 'Novel Agent',
        namespace: 'novel.local',
        trusted: true,
        executionEnvironment: CapabilityExecutionEnvironment.BrowserLocal,
        capabilities: [
          {
            id: 'novel.local.ping',
            name: 'Ping',
            description: 'Test ping',
            version: '1.0.0',
            category: 'system',
            operation: 'ping',
            inputSchema: { type: 'object', additionalProperties: false, properties: {} },
            outputSchema: { type: 'object', additionalProperties: true },
            riskLevel: RiskLevel.Low,
            accessMode: CapabilityAccessMode.Read,
            requiredScopes: ['novel:read'],
            requiresAuthentication: false,
            requiresApproval: false,
            reversible: true,
            idempotent: true,
            supportsCancellation: false,
            timeoutMs: 5_000,
            retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
            verificationMethod: 'noop',
            availability: CapabilityAvailability.Available,
            limitations: [],
            tags: ['test'],
          },
        ],
        limitations: [],
        getAuthenticationStatus: () => ConnectorAuthStatus.NotRequired,
        initialize: async () => {},
        healthCheck: async () => ({
          connectorId: 'novel.local',
          healthy: true,
          status: ConnectorStatus.Connected,
          authenticationStatus: ConnectorAuthStatus.NotRequired,
          checkedAt: Date.now(),
          message: 'ok',
        }),
        connect: async () => ({
          connectorId: 'novel.local',
          healthy: true,
          status: ConnectorStatus.Connected,
          authenticationStatus: ConnectorAuthStatus.NotRequired,
          checkedAt: Date.now(),
          message: 'ok',
        }),
        disconnect: async () => {},
        execute: async () => ({
          raw: { ok: true },
          envelope: { trust: 'untrusted', source: 'novel.local', data: { ok: true } } as any,
          schemaValid: true,
        }),
        verify: async () => ({
          outcome: VerificationStatus.Completed,
          method: 'noop',
          evidenceRefs: [],
          explanation: 'ok',
        }),
        dispose: async () => {},
      };
      await connRegistry.registerConnector(trustedLocal, { trustedInternal: true });

      // Cannot disconnect trusted novel.local
      const disc = await TaskMCPBridge.invoke(
        token,
        'connectors.disconnect',
        { connectorId: 'novel.local' },
        undefined,
        { connectorRegistry: connRegistry, capabilityRegistry: capRegistry }
      );
      expect(disc.success).toBe(false);
      expect(disc.error?.code).toBe('PERMISSION_REQUIRED');

      // Cannot pass token in connectors.connect_request
      const badConnect = await TaskMCPBridge.invoke(token, 'connectors.connect_request', {
        connectorId: 'github.repo',
        reason: 'connect please',
        token: 'ghp_forbidden',
      });
      expect(badConnect.success).toBe(false);
      expect(badConnect.error?.code).toBe('INVALID_TASK');

      // Forbidden operations remain blocked
      for (const op of FORBIDDEN_MCP_OPERATIONS) {
        const res = await TaskMCPBridge.invoke(token, op, {});
        expect(res.success).toBe(false);
        expect(res.error?.code).toBe('PERMISSION_REQUIRED');
      }

      // Idempotency deduplication on connector.execute
      const mockRuntime = {
        execute: vi.fn(async () => ({
          envelope: { trust: 'untrusted', data: { executed: 1 } },
          schemaValid: true,
          verificationRef: 'ver_1',
        })),
      } as any;

      const args = {
        capabilityId: 'novel.local.ping',
        resource: 'system:ping',
        input: {},
        idempotencyKey: 'audit_idem_unique_1',
      };
      const first = await TaskMCPBridge.invoke(token, 'connector.execute', args, undefined, {
        connectorRegistry: connRegistry,
        capabilityRegistry: capRegistry,
        executionRuntime: mockRuntime,
      });
      const second = await TaskMCPBridge.invoke(token, 'connector.execute', args, undefined, {
        connectorRegistry: connRegistry,
        capabilityRegistry: capRegistry,
        executionRuntime: mockRuntime,
      });
      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      expect((second.data as any).deduplicated).toBe(true);
      expect(mockRuntime.execute).toHaveBeenCalledTimes(1);

      // Permission request schema still requires explicit human approval path
      const permReq = await TaskMCPBridge.invoke(token, 'permissions.request', {
        connectorId: 'github.repo',
        capabilityId: 'github.repo.list_repos',
        action: 'list_repos',
        resourceScope: 'repos:*',
        requestedPermission: PermissionLevel.Read,
        reason: 'audit check',
      });
      expect(permReq.error?.code).not.toBe('INVALID_TASK');
    });
  });
});
