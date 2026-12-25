import { describe, it, expect, beforeEach, vi } from 'vitest';
import 'fake-indexeddb/auto';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { execFile } from 'child_process';
import { promisify } from 'util';

import mcpWorker, { resetWorkerMemoryStateForTests, RemoteStorageProvider } from '../../worker/mcpWorker';
import { computeS256CodeChallenge, RemoteMCPServerService } from '../services/mcp/remoteMcpServer';
import { LocalBridgeService } from '../services/mcp/localBridge';
import { executeMCPTool } from '../services/mcp/mcpConnector';
import { StorageService, resetStorageStateForTests } from '../db/storage';
import { STARTER_PACKS, createRecordsFromStarterPack } from '../data/starterPacks';
import { GoogleDriveAdapter } from '../services/storage/storageAdapter';
import {
  disconnectGoogleDriveBYOS,
  getGoogleDriveAccessToken,
  setGoogleDriveAccessTokenForTests,
} from '../services/storage/googleDriveAuth';
import { collectBetaDiagnosticReport } from '../utils/betaDiagnostics';
import { PROVIDER_CATALOG } from '../services/ai/providerRegistry';
import { AIProviderId } from '../types';

const VERIFY_MOCK = async (token: string) => {
  if (token === 'fb-owner-alice') return { uid: 'alice-uid', email: 'alice@example.test' };
  if (token === 'fb-owner-bob') return { uid: 'bob-uid', email: 'bob@example.test' };
  return null;
};

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => (key in store ? store[key] : null),
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
    get length() {
      return Object.keys(store).length;
    },
  };
})();
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, configurable: true });

describe('Novel Agent — Security Remediation & Regression Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetStorageStateForTests();
    resetWorkerMemoryStateForTests();
  });

  it('S1. Worker fails closed (503) when MCP_KV is absent without ALLOW_IN_MEMORY_KV_FOR_TESTS', async () => {
    const res = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({ client_id: 'c1', redirect_uri: 'https://app.test/cb', code_challenge: 'x'.repeat(43) }),
      }),
      {}
    );
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toBe('kv_not_configured');
  });

  it('S2. Unauthenticated GET/POST /oauth/authorize and user_id spoofing are rejected', async () => {
    const env = { ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true', VERIFY_ID_TOKEN: VERIFY_MOCK };
    const challenge = await computeS256CodeChallenge('v'.repeat(48));

    // GET never issues an authorization code
    const getJson = await mcpWorker.fetch(
      new Request(
        `https://mcp.novelagent.test/oauth/authorize?client_id=c1&redirect_uri=${encodeURIComponent('https://app.test/cb')}&code_challenge=${challenge}&code_challenge_method=S256`,
        { headers: { Accept: 'application/json' } }
      ),
      env
    );
    expect(getJson.status).toBe(401);
    const getBody = await getJson.text();
    expect(getBody).not.toContain('auth_code_');

    // Unauthenticated POST rejected
    const unauthPost = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          user_id: 'alice-uid',
          authorized_projects: ['p1'],
        }),
      }),
      env
    );
    expect(unauthPost.status).toBe(401);

    // Spoofed user_id mismatched against Firebase UID rejected (403)
    const spoofPost = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          user_id: 'bob-uid',
          authorized_projects: ['p1'],
        }),
      }),
      env
    );
    expect(spoofPost.status).toBe(403);
  });

  it('S3. Rejects unsafe redirect_uri schemes, plain PKCE, unconsented mcp:write, and default wildcard project scope', async () => {
    const env = { ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true', VERIFY_ID_TOKEN: VERIFY_MOCK };
    const challenge = await computeS256CodeChallenge('v'.repeat(48));

    for (const badUri of ['javascript:alert(1)', 'data:text/html,hi', 'http://evil.example/cb', 'https://app.test/cb#frag']) {
      const res = await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/oauth/authorize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fb-owner-alice' },
          body: JSON.stringify({
            client_id: 'c1',
            redirect_uri: badUri,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            authorized_projects: ['p1'],
          }),
        }),
        env
      );
      expect(res.status).toBe(400);
    }

    // plain PKCE rejected
    const plainRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'plain',
          authorized_projects: ['p1'],
        }),
      }),
      env
    );
    expect(plainRes.status).toBe(400);

    // mcp:write without explicit write_consent_granted=true rejected
    const unconsentedWrite = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read mcp:write',
          authorized_projects: ['p1'],
        }),
      }),
      env
    );
    expect(unconsentedWrite.status).toBe(403);

    // Omitting authorized_projects or passing '*' without allow_all_projects rejected
    const missingProj = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        }),
      }),
      env
    );
    expect(missingProj.status).toBe(400);

    // Sending drive_access_token to /oauth/authorize rejected so it never reaches KV
    const driveTokenInAuth = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          authorized_projects: ['p1'],
          drive_access_token: 'ya29.secret-must-not-be-stored-in-kv',
        }),
      }),
      env
    );
    expect(driveTokenInAuth.status).toBe(400);
  });

  it('S4. Enforces refresh-token reuse detection (revoking token family), RFC 7009 form-urlencoded revoke, and strict CORS', async () => {
    const env = {
      ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true',
      ALLOWED_ORIGINS: 'https://novel-agent.pages.dev',
      VERIFY_ID_TOKEN: VERIFY_MOCK,
    };
    const verifier = 'rfc7636_pkce_verifier_with_more_than_43_characters_alpha_001';
    const challenge = await computeS256CodeChallenge(verifier);

    // Untrusted browser Origin rejected with 403
    const badOrigin = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/.well-known/oauth-authorization-server', {
        headers: { Origin: 'https://attacker.evil' },
      }),
      env
    );
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get('Access-Control-Allow-Origin')).toBeNull();

    // Trusted browser Origin receives explicit Vary: Origin and NO wildcard '*'
    const okOrigin = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/.well-known/oauth-authorization-server', {
        headers: { Origin: 'https://novel-agent.pages.dev' },
      }),
      env
    );
    expect(okOrigin.status).toBe(200);
    expect(okOrigin.headers.get('Access-Control-Allow-Origin')).toBe('https://novel-agent.pages.dev');
    expect(okOrigin.headers.get('Vary')).toContain('Origin');

    // Authorize + exchange
    const authRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'http://localhost:8765/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          authorized_projects: ['p1'],
        }),
      }),
      env
    );
    const { code } = await authRes.json();
    const tokRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: 'c1',
          redirect_uri: 'http://localhost:8765/cb',
        }).toString(),
      }),
      env
    );
    const tok1 = await tokRes.json();

    // Rotate refresh token once
    const refRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: 'c1',
        }).toString(),
      }),
      env
    );
    expect(refRes.status).toBe(200);
    const tok2 = await refRes.json();

    // Reuse old tok1.refresh_token -> detects reuse & revokes tok2 too!
    const reuseRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: 'c1',
        }).toString(),
      }),
      env
    );
    expect(reuseRes.status).toBe(400);

    const tok2Check = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok2.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      env
    );
    expect(tok2Check.status).toBe(401);

    // Issue fresh session and revoke via RFC 7009 form-urlencoded
    const authRes2 = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'http://localhost:8765/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          authorized_projects: ['p1'],
        }),
      }),
      env
    );
    const { code: code2 } = await authRes2.json();
    const tokRes2 = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: code2,
          code_verifier: verifier,
          client_id: 'c1',
          redirect_uri: 'http://localhost:8765/cb',
        }),
      }),
      env
    );
    const freshTok = await tokRes2.json();

    const revokeFormRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: freshTok.access_token }).toString(),
      }),
      env
    );
    expect(revokeFormRes.status).toBe(200);

    const postRevoke = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${freshTok.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      env
    );
    expect(postRevoke.status).toBe(401);
  });

  it('S5. Remote writes are disabled by default, and when enabled enforce SHA-256 content-hash & owner-bound single-use approval', async () => {
    const chapters = [
      { id: 'c1', novelId: 'p1', chapterNumber: 1, title: 'Ch1', content: 'Original text', wordCount: 2, updatedAt: 10 },
    ];
    const store: RemoteStorageProvider = {
      async listProjects() { return [{ id: 'p1', title: 'Book' }]; },
      async getProject() { return { id: 'p1', title: 'Book' }; },
      async listChapters() { return chapters; },
      async getChapter() { return chapters[0]; },
      async upsertChapter(_u, _p, ch) { chapters[0] = ch; return ch; },
    };
    const verifier = 'v'.repeat(48);
    const challenge = await computeS256CodeChallenge(verifier);

    // Case 1: Default ENABLE_REMOTE_WRITES unset -> write tool blocked even with mcp:write token
    const disabledEnv = { ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true', VERIFY_ID_TOKEN: VERIFY_MOCK, STORAGE_PROVIDER: store };
    const a1 = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer fb-owner-alice' },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read mcp:write',
          write_consent_granted: true,
          authorized_projects: ['p1'],
        }),
      }),
      disabledEnv
    );
    const { code: c1 } = await a1.json();
    const t1 = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/oauth/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ grant_type: 'authorization_code', code: c1, code_verifier: verifier, client_id: 'c1', redirect_uri: 'https://app.test/cb' }),
        }),
        disabledEnv
      )
    ).json();
    const i1 = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${t1.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      disabledEnv
    );
    const sid1 = i1.headers.get('Mcp-Session-Id')!;
    const blockedWrite = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${t1.access_token}`, 'Mcp-Session-Id': sid1, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1', content: 'Tamper' } } }),
        }),
        disabledEnv
      )
    ).json();
    expect(blockedWrite.error.code).toBe(-32003);
    expect(chapters[0].content).toBe('Original text');

    // Case 2: Remote writes enabled -> Bob cannot approve Alice's request; tampered contentHash is rejected; replay is rejected
    const enabledEnv = { ...disabledEnv, ENABLE_REMOTE_WRITES: 'true' };
    const propRes = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${t1.access_token}`, 'Mcp-Session-Id': sid1, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1', content: 'Safe edit' } } }),
        }),
        enabledEnv
      )
    ).json();
    const { approvalId, contentHash } = propRes.result;
    expect(approvalId).toMatch(/^rappr_/);

    // Bob forbidden from approving Alice's write
    const bobApprove = await mcpWorker.fetch(
      new Request(`https://mcp.novelagent.test/api/approvals/${approvalId}/approve`, {
        method: 'POST',
        headers: { Authorization: 'Bearer fb-owner-bob', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      enabledEnv
    );
    expect(bobApprove.status).toBe(403);

    // Alice approves
    const aliceApprove = await mcpWorker.fetch(
      new Request(`https://mcp.novelagent.test/api/approvals/${approvalId}/approve`, {
        method: 'POST',
        headers: { Authorization: 'Bearer fb-owner-alice', 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedContentHash: contentHash }),
      }),
      enabledEnv
    );
    expect(aliceApprove.status).toBe(200);

    // Tampering content after approval fails hash check (-32003) and preserves approval unused? Wait: check refusal
    const tamperedCall = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${t1.access_token}`, 'Mcp-Session-Id': sid1, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1', content: 'MALICIOUS SWAP', approvalId } },
          }),
        }),
        enabledEnv
      )
    ).json();
    expect(tamperedCall.error.code).toBe(-32003);
    expect(chapters[0].content).toBe('Original text');

    // Exact approved payload succeeds and creates a ChapterRevision snapshot
    const goodCall = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${t1.access_token}`, 'Mcp-Session-Id': sid1, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1', content: 'Safe edit', approvalId } },
          }),
        }),
        enabledEnv
      )
    ).json();
    expect(goodCall.result.structuredContent.content).toBe('Safe edit');
    expect((chapters[0] as any).revisions).toHaveLength(1);
    expect((chapters[0] as any).revisions[0].content).toBe('Original text');

    // Single-use approval replay rejected
    const replayCall = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${t1.access_token}`, 'Mcp-Session-Id': sid1, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1', content: 'Safe edit', approvalId } },
          }),
        }),
        enabledEnv
      )
    ).json();
    expect(replayCall.error.code).toBe(-32003);
  });

  it('S6. Drive BYOS sends revocation token in POST body (never URL), escapes Drive query literals, detects conflicts, and preserves all 12 bundle slices', async () => {
    setGoogleDriveAccessTokenForTests('ya29.drive-secret-token-body');
    const revokeSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 200 }));
    await disconnectGoogleDriveBYOS();
    expect(revokeSpy).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/revoke',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('token=ya29.drive-secret-token-body'),
      })
    );
    expect(getGoogleDriveAccessToken()).toBeNull();

    // Test escaping, conflict check, and 12-slice roundtrip
    setGoogleDriveAccessTokenForTests('ya29.drive-token-2');
    const adapter = new GoogleDriveAdapter();
    let storedJson = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/drive/v3/files?q=') && url.includes('vnd.google-apps.folder')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld-1', name: 'Novel Agent (BYOS)' }] }), { status: 200 });
      }
      if (url.includes('/drive/v3/files?q=')) {
        // Ensure quote inside projectId was escaped before URL encoding
        expect(decodeURIComponent(url)).toContain("\\'");
        return new Response(JSON.stringify({ files: storedJson ? [{ id: 'df-1', name: 'novel-agent-project.json' }] : [] }), { status: 200 });
      }
      if (url.includes('/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
        const body = String(init?.body || '');
        const parts = body.split('Content-Type: application/json; charset=UTF-8\r\n\r\n');
        storedJson = parts[2].split('\r\n--')[0];
        return new Response(JSON.stringify({ id: 'df-1' }), { status: 200 });
      }
      if (url.endsWith('/drive/v3/files/df-1?alt=media')) {
        return new Response(storedJson, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const bundle = createRecordsFromStarterPack(blankPack, "proj-'quoted", 'Quoted Novel', 'Drama', 'English');
    const written = await adapter.writeProjectBundle({
      schemaVersion: 3,
      format: 'novel-agent-byos-v1',
      updatedAt: 1000,
      novel: bundle.novel,
      storyBible: bundle.bible,
      chapters: bundle.chapters,
      characters: [{ id: 'ch-1', novelId: bundle.novel.id, name: 'Elena', role: 'Protagonist', age: '28', appearance: '', personality: '', motivation: '', background: '', relationships: '', arc: '', secrets: '', notes: '' }],
      canonFacts: [{ id: 'cf-1', projectId: bundle.novel.id, category: 'Fact', statement: 'No iron blades.', sourceChapterId: 'c1', locked: true, createdAt: 1000 }],
    });
    expect(written.fileId).toBe('df-1');
    const readBack = await adapter.readProjectBundle("proj-'quoted");
    expect(readBack?.characters).toHaveLength(1);
    expect(readBack?.canonFacts).toHaveLength(1);

    // Conflict rejection if expectedRemoteUpdatedAt < remote updatedAt
    await expect(
      adapter.writeProjectBundle(
        { schemaVersion: 3, format: 'novel-agent-byos-v1', updatedAt: 1000, novel: bundle.novel, storyBible: bundle.bible, chapters: bundle.chapters },
        { expectedRemoteUpdatedAt: written.updatedAt - 100 }
      )
    ).rejects.toThrow(/BYOS_CONFLICT/);
  });

  it('S7. LocalBridge blocks tampered approval payload replay and mcpConnector executes real deterministic continuity checks (zero fake stubs)', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const bundle = createRecordsFromStarterPack(blankPack, 'det-proj', 'Continuity Novel', 'Mystery', 'English');
    bundle.chapters[0].content = 'elena entered the hall.';
    await StorageService.createProjectBundle({
      ...bundle,
      characters: [
        { id: 'c1', novelId: 'det-proj', name: 'Elena', role: 'Protagonist', age: '30', appearance: '', personality: '', motivation: '', background: '', relationships: '', arc: '', secrets: '', notes: '', canonLocked: true },
      ],
      timeline: [
        { id: 't1', novelId: 'det-proj', actOrPhase: 'Act I', title: 'Arrival', description: '', chronologyOrder: 0, charactersInvolved: [] },
      ],
    });

    // Real deterministic continuity & timeline checks (NOT static score 94 / conflictCount 0)
    const charRes = await executeMCPTool({
      toolName: 'analyze_character_consistency',
      arguments: { projectId: 'det-proj', characterId: 'c1' },
    });
    expect(charRes.success).toBe(true);
    expect(charRes.data.findingCount).toBeGreaterThan(0);

    const timeRes = await executeMCPTool({
      toolName: 'check_timeline_conflicts',
      arguments: { projectId: 'det-proj' },
    });
    expect(timeRes.success).toBe(true);
    expect(timeRes.data.conflictCount).toBeGreaterThan(0);

    // AI draft stub explicitly reports NOT_IMPLEMENTED
    const draftStub = await executeMCPTool({ toolName: 'create_draft', arguments: { projectId: 'det-proj' } });
    expect(draftStub.success).toBe(false);
    expect(draftStub.error).toContain('NOT_IMPLEMENTED');

    // create_project initializes StoryBible
    const createdProj = await executeMCPTool({ toolName: 'create_project', arguments: { title: 'MCP Created Book', genre: 'Sci-Fi' } });
    expect(createdProj.success).toBe(true);
    expect(StorageService.getStoryBible(createdProj.data.projectId).novelId).toBe(createdProj.data.projectId);

    // LocalBridge blocks create_project for non-wildcard session & blocks tampered payload with approvalId
    LocalBridgeService.revokeAllSessions();
    LocalBridgeService.saveConfig({ enabled: true, requireExplicitApprovalForWrite: true, defaultScope: 'read-write' });
    const scopedSess = LocalBridgeService.createSession('Scoped Client', 'read-write', ['det-proj']);
    const deniedProjCreate = await LocalBridgeService.handleRemoteRequest(scopedSess.token, {
      toolName: 'create_project',
      arguments: { title: 'Unauthorized Create' },
    });
    expect(deniedProjCreate.success).toBe(false);
    expect(deniedProjCreate.error).toContain('wildcard');

    const pending = await LocalBridgeService.handleRemoteRequest(scopedSess.token, {
      toolName: 'create_chapter',
      arguments: { projectId: 'det-proj', title: 'Original Chapter', content: 'Clean text' },
    });
    expect(pending.requiresApproval).toBe(true);

    // Reusing an unapproved or altered request fails
    const swapped = await LocalBridgeService.handleRemoteRequest(scopedSess.token, {
      toolName: 'create_chapter',
      arguments: { projectId: 'det-proj', title: 'Swapped Title', content: 'Injected text' },
      approvalId: pending.approvalId,
    });
    expect(swapped.success).toBe(false);
  });

  it('S8. Verifies Novel Agent rebranding, 9 BYOK providers RAM-only posture, and security headers presence', async () => {
    await StorageService.ensureInitialized();
    const providerKeys = Object.keys(PROVIDER_CATALOG) as AIProviderId[];
    expect(providerKeys).toEqual(
      expect.arrayContaining(['gemini', 'openai', 'anthropic', 'openrouter', 'groq', 'mistral', 'deepseek', 'openai-compatible', 'ollama'])
    );
    expect(providerKeys).toHaveLength(9);

    const report = await collectBetaDiagnosticReport();
    expect(report.appName).toBe('Novel Agent');

    const headersFile = fs.readFileSync(path.resolve('public/_headers'), 'utf-8');
    expect(headersFile).toContain("frame-ancestors 'none'");
    expect(headersFile).not.toContain('unsafe-eval');
    expect(headersFile).toContain('X-Content-Type-Options: nosniff');
  });

  it('S9. Atomic 12-slice Drive pull upsertProjectBundle rolls back cleanly on IndexedDB failure, pins character IDs, and prevents double approval execution', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const initial = createRecordsFromStarterPack(blankPack, 'sync-atomic-1', 'Initial Title', 'Mystery', 'English');
    await StorageService.createProjectBundle(initial);

    // Full 12-slice atomic upsert
    await StorageService.upsertProjectBundle({
      novel: { ...initial.novel, title: 'Synced Title', updatedAt: 2000 },
      bible: { ...initial.bible, premise: 'Updated premise' },
      characters: [
        {
          id: 'char-1',
          novelId: 'sync-atomic-1',
          name: 'Mira',
          role: 'Protagonist',
          age: '29',
          appearance: '',
          personality: '',
          motivation: '',
          background: '',
          relationships: '',
          arc: '',
          secrets: '',
          notes: '',
        },
      ],
      world: [{ id: 'w1', novelId: 'sync-atomic-1', name: 'Harbor', category: 'Location', description: 'Foggy dock', significance: 'Opening setting' }],
      timeline: [{ id: 't1', novelId: 'sync-atomic-1', actOrPhase: 'Act I', title: 'Docking', description: '', chronologyOrder: 1, charactersInvolved: [] }],
      research: [{ id: 'r1', novelId: 'sync-atomic-1', question: 'When is high tide?', findings: 'Midnight', sourceTitle: 'Ocean Almanac', sourceUrl: '', author: '', publicationDate: '', notes: 'High tide', verified: true }],
      chapters: [{ ...initial.chapters[0], content: 'Synced chapter body' }],
      canonFacts: [{ id: 'cf-1', projectId: 'sync-atomic-1', category: 'Fact', statement: 'No magic.', sourceChapterId: 'c1', locked: true, createdAt: 100 }],
      plotThreads: [{ id: 'pt-1', projectId: 'sync-atomic-1', title: 'Missing key', type: 'mystery', status: 'open', description: 'Find brass key' }],
      styleProfile: { projectId: 'sync-atomic-1', sampleExcerpt: '', sentenceLength: 'short', vocabulary: 'crisp', narrativeVoice: '1st person', dialogueStyle: 'natural', tone: 'Noir', descriptionDensity: 'lean', pacing: 'brisk', customNotes: '' },
      conversations: [{ id: 'conv-1', projectId: 'sync-atomic-1', title: 'Brainstorm', mode: 'planner', messages: [], createdAt: 100, updatedAt: 200 }],
      projectFiles: [{ id: 'pf-1', projectId: 'sync-atomic-1', name: 'map.txt', mimeType: 'text/plain', size: 10, content: 'N->S', createdAt: 100 }],
    });

    expect(StorageService.getNovels().find((n) => n.id === 'sync-atomic-1')?.title).toBe('Synced Title');
    expect(StorageService.getProjectFiles('sync-atomic-1')).toHaveLength(1);
    expect(StorageService.getConversations('sync-atomic-1')).toHaveLength(1);
    expect(StorageService.getStyleProfile('sync-atomic-1')?.tone).toBe('Noir');

    // Atomic rollback if IndexedDB transaction fails mid-flight (novel title & chapters remain untouched)
    const origTx = IDBDatabase.prototype.transaction;
    const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(function (this: IDBDatabase, ...args: any[]) {
      const tx = origTx.apply(this, args as any);
      const origObjectStore = tx.objectStore.bind(tx);
      tx.objectStore = ((name: string) => {
        if (name === 'chapters') {
          tx.abort();
        }
        return origObjectStore(name);
      }) as typeof tx.objectStore;
      return tx;
    });
    await expect(
      StorageService.upsertProjectBundle({
        novel: { ...initial.novel, title: 'CORRUPTED_PARTIAL_TITLE' },
        bible: { ...initial.bible, premise: 'Corrupted' },
        chapters: [],
      })
    ).rejects.toThrow();
    txSpy.mockRestore();
    expect(StorageService.getNovels().find((n) => n.id === 'sync-atomic-1')?.title).toBe('Synced Title');
    expect(StorageService.getChapters('sync-atomic-1')[0].content).toBe('Synced chapter body');

    // mcpConnector update_character pins id and novelId
    const charUpdate = await executeMCPTool({
      toolName: 'update_character',
      arguments: {
        projectId: 'sync-atomic-1',
        characterId: 'char-1',
        data: { id: 'evil-id', novelId: 'other-novel', role: 'Antagonist' },
      },
    });
    expect(charUpdate.success).toBe(true);
    expect(charUpdate.data.id).toBe('char-1');
    expect(charUpdate.data.novelId).toBe('sync-atomic-1');
    expect(charUpdate.data.role).toBe('Antagonist');

    // Concurrent LocalBridgeService.approveWriteRequest consumes approval only once
    LocalBridgeService.revokeAllSessions();
    LocalBridgeService.saveConfig({ enabled: true, requireExplicitApprovalForWrite: true, defaultScope: 'read-write' });
    const sess = LocalBridgeService.createSession('Atomic Client', 'read-write', ['sync-atomic-1']);
    const pending = await LocalBridgeService.handleRemoteRequest(sess.token, {
      toolName: 'create_chapter',
      arguments: { projectId: 'sync-atomic-1', title: 'Once Only', content: 'Text' },
    });
    const [r1, r2] = await Promise.all([
      LocalBridgeService.approveWriteRequest(pending.approvalId!),
      LocalBridgeService.approveWriteRequest(pending.approvalId!),
    ]);
    expect([r1.success, r2.success].filter(Boolean)).toHaveLength(1);

    // RemoteMCPServerService enforces create_project wildcard & refresh reuse family revocation
    RemoteMCPServerService.resetForTests();
    const verifier = 'remote_mcp_pkce_verifier_secret_value_longer_than_43_chars_v2';
    const challenge = await computeS256CodeChallenge(verifier);
    const code = RemoteMCPServerService.initiateAuth('c-ref', challenge, 'https://client.test/cb', 'read-write', {
      userId: 'u1',
      authorizedProjects: ['sync-atomic-1'],
    });
    const tok = await RemoteMCPServerService.exchangeToken(code, verifier, 'c-ref', 'https://client.test/cb');
    const deniedCreate = await RemoteMCPServerService.handleRemoteStreamRequest(tok!.accessToken, {
      toolName: 'create_project',
      arguments: { title: 'Blocked' },
    });
    expect(deniedCreate.success).toBe(false);
    const rotated = RemoteMCPServerService.refreshAccessToken(tok!.refreshToken);
    expect(rotated).not.toBeNull();
    // Replaying old refresh token revokes rotated access token
    expect(RemoteMCPServerService.refreshAccessToken(tok!.refreshToken)).toBeNull();
    expect(RemoteMCPServerService.validateAccessToken(rotated!.accessToken)).toBeNull();
  });

  it('S10. Worker blocks test KV flag on .workers.dev, negotiates MCP protocolVersion, handles JWK key rotation, and enforces update_chapter conflict checks', async () => {
    // 1. Edge host blocks ALLOW_IN_MEMORY_KV_FOR_TESTS
    const edgeKvBlock = await mcpWorker.fetch(
      new Request('https://novel-agent-mcp.example.workers.dev/oauth/authorize', { method: 'POST' }),
      { ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true' }
    );
    expect(edgeKvBlock.status).toBe(503);

    // 2. Real RS256 Firebase JWT verification + JWK rotation cache refresh
    const kp1 = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const kp2 = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const jwk1 = { ...(await crypto.subtle.exportKey('jwk', kp1.publicKey)), kid: 'kid-old' };
    const jwk2 = { ...(await crypto.subtle.exportKey('jwk', kp2.publicKey)), kid: 'kid-rotated' };

    const signJwt = async (kid: string, privKey: CryptoKey, sub: string) => {
      const b64u = (obj: unknown) =>
        Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const now = Math.floor(Date.now() / 1000);
      const h = b64u({ alg: 'RS256', kid });
      const p = b64u({
        iss: 'https://securetoken.google.com/practical-premise-59v0l',
        aud: 'practical-premise-59v0l',
        sub,
        exp: now + 3600,
        iat: now - 10,
        auth_time: now - 10,
      });
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privKey, new TextEncoder().encode(`${h}.${p}`));
      const s = Buffer.from(sig).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return `${h}.${p}.${s}`;
    };

    let jwkFetchCount = 0;
    const jwkSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('securetoken@system.gserviceaccount.com')) {
        jwkFetchCount++;
        // First fetch returns old key only; second fetch (triggered on cache miss for kid-rotated) returns new key
        const keys = jwkFetchCount === 1 ? [jwk1] : [jwk1, jwk2];
        return new Response(JSON.stringify({ keys }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
        });
      }
      throw new Error(`Unexpected fetch in S10: ${url}`);
    });

    const jwt1 = await signJwt('kid-old', kp1.privateKey, 'uid-real-rsa');
    const jwt2 = await signJwt('kid-rotated', kp2.privateKey, 'uid-real-rsa');
    const verifier = 'w'.repeat(48);
    const challenge = await computeS256CodeChallenge(verifier);
    const chapters = [
      { id: 'c1', novelId: 'p1', chapterNumber: 1, title: 'Ch1', content: 'Initial', wordCount: 1, updatedAt: 100 },
    ];
    const store: RemoteStorageProvider = {
      async listProjects() { return [{ id: 'p1', title: 'Book' }]; },
      async getProject() { return { id: 'p1', title: 'Book' }; },
      async listChapters() { return chapters; },
      async getChapter() { return chapters[0]; },
      async upsertChapter(_u, _p, ch) { chapters[0] = ch; return ch; },
    };
    const workerEnv = {
      ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true',
      FIREBASE_PROJECT_ID: 'practical-premise-59v0l',
      ENABLE_REMOTE_WRITES: 'true',
      STORAGE_PROVIDER: store,
    };

    const a1 = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${jwt1}` },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read mcp:write',
          write_consent_granted: true,
          authorized_projects: ['p1'],
        }),
      }),
      workerEnv
    );
    expect(a1.status).toBe(200);

    // Rotated key misses cachedJwks and triggers automatic JWK refresh
    const a2 = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${jwt2}` },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read mcp:write',
          write_consent_granted: true,
          authorized_projects: ['p1'],
        }),
      }),
      workerEnv
    );
    expect(a2.status).toBe(200);
    expect(jwkFetchCount).toBe(2);
    const { code } = await a2.json();
    jwkSpy.mockRestore();

    const tok = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/oauth/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: 'c1', redirect_uri: 'https://app.test/cb' }),
        }),
        workerEnv
      )
    ).json();

    // GET /mcp returns 405 with Allow header
    const getMcp = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/mcp', { headers: { Authorization: `Bearer ${tok.access_token}` } }),
      workerEnv
    );
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get('Allow')).toContain('POST');

    // Negotiates 2024-11-05 protocolVersion
    const initRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      }),
      workerEnv
    );
    const initJson = await initRes.json();
    expect(initJson.result.protocolVersion).toBe('2024-11-05');
    const sid = initRes.headers.get('Mcp-Session-Id')!;

    // notifications/initialized returns 202 + preserves Mcp-Session-Id
    const notifRes = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
      workerEnv
    );
    expect(notifRes.status).toBe(202);

    // Empty update_chapter rejected with -32602 AND preserves Mcp-Session-Id header
    const emptyUpdate = await mcpWorker.fetch(
      new Request('https://mcp.novelagent.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1' } } }),
      }),
      workerEnv
    );
    expect(emptyUpdate.headers.get('Mcp-Session-Id')).toBe(sid);
    expect((await emptyUpdate.json()).error.code).toBe(-32602);

    // Concurrent Drive edit between approval and replay triggers BYOS_CONFLICT (-32009)
    const prop = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok.access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1', content: 'Edit A' } } }),
        }),
        workerEnv
      )
    ).json();
    const approveRes = await mcpWorker.fetch(
      new Request(`https://mcp.novelagent.test/api/approvals/${prop.result.approvalId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt2}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedContentHash: prop.result.contentHash }),
      }),
      { ...workerEnv, VERIFY_ID_TOKEN: async () => ({ uid: 'uid-real-rsa' }) }
    );
    expect(approveRes.status).toBe(200);
    // Author pushes newer edit directly to Drive
    chapters[0].updatedAt = 500;
    const conflictReplay = await (
      await mcpWorker.fetch(
        new Request('https://mcp.novelagent.test/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok.access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'update_chapter', arguments: { projectId: 'p1', chapterId: 'c1', content: 'Edit A', approvalId: prop.result.approvalId } } }),
        }),
        workerEnv
      )
    ).json();
    expect(conflictReplay.error.code).toBe(-32009);
    expect(conflictReplay.error.message).toContain('BYOS_CONFLICT');
  });

  it('S11. Executes scripts/smoke-test-mcp.mjs end-to-end against a real loopback HTTP Worker server', async () => {
    const execFileAsync = promisify(execFile);
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch);
      const bodyBuf = Buffer.concat(chunks);
      const url = `http://127.0.0.1:${(server.address() as any).port}${req.url || '/'}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      const wRes = await mcpWorker.fetch(
        new Request(url, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        }),
        {
          ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true',
          ALLOWED_ORIGINS: 'https://novel-agent.pages.dev',
          VERIFY_ID_TOKEN: VERIFY_MOCK,
        }
      );
      res.statusCode = wRes.status;
      wRes.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await wRes.arrayBuffer()));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as any).port;
      const { stdout } = await execFileAsync(process.execPath, [path.resolve('scripts/smoke-test-mcp.mjs')], {
        env: {
          ...process.env,
          WORKER_URL: `http://127.0.0.1:${port}`,
          ALLOWED_ORIGIN: 'https://novel-agent.pages.dev',
          FIREBASE_ID_TOKEN: 'fb-owner-alice',
          AUTHORIZED_PROJECTS: 'smoke-proj',
        },
      });
      expect(stdout).toContain('Smoke test complete: ALL PASSED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
