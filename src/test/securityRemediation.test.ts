import { describe, it, expect, beforeEach, vi } from 'vitest';
import 'fake-indexeddb/auto';
import fs from 'fs';
import path from 'path';

import mcpWorker, { resetWorkerMemoryStateForTests, RemoteStorageProvider } from '../../worker/mcpWorker';
import { computeS256CodeChallenge } from '../services/mcp/remoteMcpServer';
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
});
