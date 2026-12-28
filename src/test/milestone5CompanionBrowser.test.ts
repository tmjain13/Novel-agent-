import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { startCompanionServer, type CompanionServerInstance } from '../../companion/src/server';
import { EvidenceManager } from '../../companion/src/evidenceManager';
import { redactSecrets, sanitizeFileName } from '../../companion/src/security';
import { PlaywrightAdapter } from '../../companion/src/playwrightAdapter';
import { BrowserCompanionClient } from '../services/connectors/browser/browserCompanionClient';
import { createBrowserCompanionConnector } from '../services/connectors/browser/browserConnector';
import { verifyBrowserOutcome } from '../services/agent/executionVerifiers';
import { VerificationStatus } from '../services/agent/contracts';
import {
  clearGitHubSessionToken,
  hasGitHubSessionToken,
  setGitHubSessionToken,
} from '../services/connectors/github/githubConnector';
import {
  clearCloudflareSessionToken,
  hasCloudflareSessionToken,
  setCloudflareSessionToken,
} from '../services/connectors/cloudflare/cloudflareConnector';
import {
  clearSelectedLocalFiles,
  listSelectedLocalFiles,
  registerSelectedLocalFile,
} from '../services/connectors/files/fileConnector';

const ALLOWED_ORIGIN = 'http://127.0.0.1:4173';

function hmacSha256Hex(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function sendRawLoopbackRequest(options: {
  port: number;
  method: string;
  urlPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.urlPath,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('Milestone 5 — Local Companion Loopback Security Protocol', () => {
  const activeServers: CompanionServerInstance[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) await srv.shutdown();
    }
    clearGitHubSessionToken();
    clearCloudflareSessionToken();
    clearSelectedLocalFiles();
  });

  async function bootTestCompanion(overrides?: {
    allowedPwaOrigins?: string[];
    allowLocalhostForDev?: boolean;
    downloadRootDir?: string;
  }) {
    const srv = await startCompanionServer({
      host: '127.0.0.1',
      port: 0,
      allowedPwaOrigins: overrides?.allowedPwaOrigins ?? [ALLOWED_ORIGIN],
      allowLocalhostForDev: overrides?.allowLocalhostForDev ?? false,
      downloadRootDir: overrides?.downloadRootDir,
    });
    activeServers.push(srv);
    return srv;
  }

  it('refuses to bind to non-loopback host (0.0.0.0)', async () => {
    await expect(
      startCompanionServer({ host: '0.0.0.0', port: 0 })
    ).rejects.toThrow(/non-loopback/i);
  });

  it('exposes non-sensitive loopback health metadata without leaking secrets', async () => {
    const srv = await bootTestCompanion();
    const { view, oneTimeToken } = srv.createPairingChallenge();
    const res = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'GET',
      urlPath: '/health',
      headers: { Host: `127.0.0.1:${srv.port}`, Origin: ALLOWED_ORIGIN },
    });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
    expect(res.body).not.toContain(oneTimeToken);
    expect(res.body).not.toContain(view.challengeId);
    const json = JSON.parse(res.body);
    expect(json.loopbackOnly).toBe(true);
    expect(typeof json.platform).toBe('string');
    expect(typeof json.chromiumAvailable).toBe('boolean');
  });

  it('rejects DNS-rebinding Host headers and unapproved Origins with 403', async () => {
    const srv = await bootTestCompanion();
    const badHost = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'GET',
      urlPath: '/health',
      headers: { Host: 'evil.rebind.example:47821' },
    });
    expect(badHost.status).toBe(403);
    expect(JSON.parse(badHost.body).error).toBe('INVALID_HOST');

    const badOrigin = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'GET',
      urlPath: '/health',
      headers: { Host: `127.0.0.1:${srv.port}`, Origin: 'https://evil.example' },
    });
    expect(badOrigin.status).toBe(403);
    expect(JSON.parse(badOrigin.body).error).toBe('ORIGIN_NOT_ALLOWED');
    expect(badOrigin.headers['access-control-allow-origin']).toBeUndefined();

    const badPreflight = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'OPTIONS',
      urlPath: '/v1/command',
      headers: { Host: `127.0.0.1:${srv.port}`, Origin: 'https://evil.example' },
    });
    expect(badPreflight.status).toBe(403);
  });

  it('enforces explicit confirmation, valid single-use token, and rejects reuse', async () => {
    const srv = await bootTestCompanion();
    const { view, oneTimeToken } = srv.createPairingChallenge();

    const noConfirmBody = JSON.stringify({
      challengeId: view.challengeId,
      oneTimeToken,
      userConfirmed: false,
    });
    const noConfirmRes = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/pair/confirm',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: noConfirmBody,
    });
    expect(noConfirmRes.status).toBe(403);

    const wrongTokenRes = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/pair/confirm',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        challengeId: view.challengeId,
        oneTimeToken: 'wrong-token-value',
        userConfirmed: true,
      }),
    });
    expect(wrongTokenRes.status).toBe(401);

    const okRes = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/pair/confirm',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        challengeId: view.challengeId,
        oneTimeToken,
        userConfirmed: true,
      }),
    });
    expect(okRes.status).toBe(200);
    const paired = JSON.parse(okRes.body);
    expect(paired.ok).toBe(true);
    expect(paired.boundOrigin).toBe(ALLOWED_ORIGIN);

    // Token reuse must fail
    const reuseRes = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/pair/confirm',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        challengeId: view.challengeId,
        oneTimeToken,
        userConfirmed: true,
      }),
    });
    expect(reuseRes.status).toBe(401);
  });

  it('authenticates HMAC requests, blocks replay/stale timestamps/forbidden commands, and revokes on disconnect', async () => {
    const srv = await bootTestCompanion();
    const { view, oneTimeToken } = srv.createPairingChallenge();
    const pairRes = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/pair/confirm',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ challengeId: view.challengeId, oneTimeToken, userConfirmed: true }),
    });
    const paired = JSON.parse(pairRes.body) as { companionSessionId: string; sessionSecret: string };

    const sign = (body: string, ts: string, nonce: string, urlPath = '/v1/command') => {
      const payload = `POST\n${urlPath}\n${ts}\n${nonce}\n${sha256Hex(body)}`;
      return hmacSha256Hex(paired.sessionSecret, payload);
    };

    // Valid read-only command
    const listBody = JSON.stringify({ command: 'browser.session.list' });
    const ts = String(Date.now());
    const nonce = 'nonce_replay_check_001';
    const okCmd = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/command',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        'X-Companion-Session': paired.companionSessionId,
        'X-Companion-Timestamp': ts,
        'X-Companion-Nonce': nonce,
        'X-Companion-Signature': sign(listBody, ts, nonce),
      },
      body: listBody,
    });
    expect(okCmd.status).toBe(200);
    expect(JSON.parse(okCmd.body).ok).toBe(true);

    // Replayed nonce must be rejected
    const replay = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/command',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        'X-Companion-Session': paired.companionSessionId,
        'X-Companion-Timestamp': ts,
        'X-Companion-Nonce': nonce,
        'X-Companion-Signature': sign(listBody, ts, nonce),
      },
      body: listBody,
    });
    expect(replay.status).toBe(401);

    // Stale timestamp must be rejected
    const staleTs = String(Date.now() - 120_000);
    const staleNonce = 'nonce_stale_002';
    const stale = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/command',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        'X-Companion-Session': paired.companionSessionId,
        'X-Companion-Timestamp': staleTs,
        'X-Companion-Nonce': staleNonce,
        'X-Companion-Signature': sign(listBody, staleTs, staleNonce),
      },
      body: listBody,
    });
    expect(stale.status).toBe(401);

    // Forbidden arbitrary commands must be blocked
    for (const forbidden of ['shell.exec', 'fs.read', 'page.evaluate', 'cookies.export']) {
      const fBody = JSON.stringify({ command: forbidden });
      const fTs = String(Date.now());
      const fNonce = `nonce_forbid_${forbidden.replace(/[^A-Za-z0-9_]/g, '_')}`;
      const fRes = await sendRawLoopbackRequest({
        port: srv.port,
        method: 'POST',
        urlPath: '/v1/command',
        headers: {
          Host: `127.0.0.1:${srv.port}`,
          Origin: ALLOWED_ORIGIN,
          'Content-Type': 'application/json',
          'X-Companion-Session': paired.companionSessionId,
          'X-Companion-Timestamp': fTs,
          'X-Companion-Nonce': fNonce,
          'X-Companion-Signature': sign(fBody, fTs, fNonce),
        },
        body: fBody,
      });
      expect(fRes.status).toBe(403);
      expect(JSON.parse(fRes.body).error.code).toBe('FORBIDDEN_CAPABILITY');
    }

    // Disconnect revokes session immediately
    const discBody = '{}';
    const dTs = String(Date.now());
    const dNonce = 'nonce_disconnect_001';
    const discRes = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/disconnect',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        'X-Companion-Session': paired.companionSessionId,
        'X-Companion-Timestamp': dTs,
        'X-Companion-Nonce': dNonce,
        'X-Companion-Signature': sign(discBody, dTs, dNonce, '/v1/disconnect'),
      },
      body: discBody,
    });
    expect(discRes.status).toBe(200);

    const afterTs = String(Date.now());
    const afterNonce = 'nonce_after_disconnect';
    const afterRes = await sendRawLoopbackRequest({
      port: srv.port,
      method: 'POST',
      urlPath: '/v1/command',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        'X-Companion-Session': paired.companionSessionId,
        'X-Companion-Timestamp': afterTs,
        'X-Companion-Nonce': afterNonce,
        'X-Companion-Signature': sign(listBody, afterTs, afterNonce),
      },
      body: listBody,
    });
    expect(afterRes.status).toBe(401);
  });

  it('works end-to-end with BrowserCompanionClient & BrowserCompanionConnector', async () => {
    const srv = await bootTestCompanion();
    const { view, oneTimeToken } = srv.createPairingChallenge();
    const client = new BrowserCompanionClient({ port: srv.port });

    const preHealth = await client.checkHealth();
    expect(preHealth.running).toBe(true);
    expect(preHealth.paired).toBe(false);
    expect(preHealth.loopbackOnly).toBe(true);

    await client.confirmPair({
      challengeId: view.challengeId,
      oneTimeToken,
      userConfirmed: true,
    });
    expect(client.isPaired()).toBe(true);

    const connector = createBrowserCompanionConnector(client);
    const capIds = connector.capabilities.map((c) => c.id);
    expect(capIds).toContain('browser.companion.page.find_text');
    expect(capIds).toContain('browser.companion.page.metadata');

    const health = await connector.healthCheck();
    expect(health.healthy).toBe(true);

    const res = await client.executeCommand<{ sessions: unknown[] }>({
      command: 'browser.session.list',
    });
    expect(res.ok).toBe(true);
    expect(Array.isArray(res.data?.sessions)).toBe(true);

    await client.disconnect();
    expect(client.isPaired()).toBe(false);
  });
});

describe('Milestone 5 — Filesystem Containment, Challenge Detection & Credential Isolation', () => {
  it('enforces download root containment and rejects empty/traversal session IDs', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-m5-ev-'));
    const tempFile = path.join(tmpRoot, 'incoming.txt');
    await fs.writeFile(tempFile, 'safe-content', 'utf8');

    const manager = new EvidenceManager({
      maxEvidencePerSession: 10,
      maxScreenshotBytes: 1024 * 1024,
      maxDownloadBytes: 1024 * 1024,
      downloadRootDir: path.join(tmpRoot, 'downloads'),
    });

    expect(() => manager.getSessionDownloadDir('../../etc')).not.toThrow();
    const dir = manager.getSessionDownloadDir('../../etc');
    expect(dir.startsWith(path.resolve(tmpRoot, 'downloads') + path.sep)).toBe(true);

    // Pure punctuation / empty session ID must be rejected so root dir is never targeted
    expect(() => manager.getSessionDownloadDir('..//..')).toThrow(/no valid characters/i);

    expect(sanitizeFileName('../../secret.txt')).toBe('secret.txt');

    const record = await manager.storeIsolatedDownload({
      sessionId: 'sess_safe_01',
      origin: 'https://example.com',
      suggestedFileName: '../../payload.txt',
      sourceTempPath: tempFile,
    });
    expect(record.safeFileName).toBe('payload.txt');
    expect(record.isolatedPath.startsWith(path.resolve(tmpRoot, 'downloads') + path.sep)).toBe(true);

    await manager.cleanupAll();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('redacts tokens and flags login/CAPTCHA challenges honestly via verifyBrowserOutcome', () => {
    const syntheticGhToken = ['ghp', 'x'.repeat(32)].join('_');
    const redacted = redactSecrets(`Bearer secret_token_1234567890 ${syntheticGhToken}`);
    expect(redacted).not.toContain('secret_token_1234567890');
    expect(redacted).not.toContain(syntheticGhToken);

    const challengeCheck = verifyBrowserOutcome('browser.page.metadata', {
      url: 'https://example.com/login',
      title: 'Sign in - Verify you are human',
      authChallengeDetected: true,
    });
    expect(challengeCheck.outcome).toBe(VerificationStatus.BlockedByPermission);

    const originMismatch = verifyBrowserOutcome(
      'browser.navigate',
      { url: 'https://phish.example/home', title: 'Home' },
      { expectedOrigin: 'https://trusted.example' }
    );
    expect(originMismatch.outcome).toBe(VerificationStatus.Failed);
  });

  it('supports safe read-only findText and metadata with challenge detection using PlaywrightAdapter', async () => {
    const mockPage = {
      url: () => 'https://example.com/account',
      title: async () => 'Account Sign In',
      locator: (selector: string) => {
        if (selector === 'input[type="password"]') {
          return { count: async () => 1 };
        }
        if (selector.includes('recaptcha')) {
          return { count: async () => 1 };
        }
        if (selector === 'body') {
          return {
            innerText: async () => 'Please verify you are human before reading Novel Agent status updates.',
          };
        }
        if (selector === 'meta[name="description"]') {
          return { first: () => ({ getAttribute: async () => 'Account login portal' }) };
        }
        if (selector === 'html') {
          return { first: () => ({ getAttribute: async () => 'en' }) };
        }
        if (selector === 'link[rel="canonical"]') {
          return { first: () => ({ getAttribute: async () => 'https://example.com/account' }) };
        }
        return { count: async () => 2 };
      },
    };

    const adapter = new PlaywrightAdapter({
      limits: {
        maxActiveSessions: 2,
        maxConcurrentTasks: 2,
        navigationTimeoutMs: 5000,
        actionTimeoutMs: 5000,
        sessionIdleTimeoutMs: 60000,
        sessionTtlMs: 60000,
        maxScreenshotBytes: 1024 * 1024,
        maxExtractedTextBytes: 10000,
        maxDownloadBytes: 1024 * 1024,
        maxRequestBodyBytes: 65536,
        pairingChallengeTtlMs: 60000,
        timestampSkewMs: 30000,
        maxNonces: 100,
        maxEvidencePerSession: 20,
      },
      evidence: new EvidenceManager({
        maxEvidencePerSession: 10,
        maxScreenshotBytes: 1024 * 1024,
        maxDownloadBytes: 1024 * 1024,
      }),
    });

    const fakeSession = {
      info: {
        sessionId: 'sess_mock_01',
        userId: 'local_user',
        clientId: 'local_client',
        status: 'ready' as const,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        expiresAt: Date.now() + 60000,
        allowedOrigins: ['https://example.com'],
        allowLocalhostForDev: false,
        permissionScope: 'read-only' as const,
        currentUrl: 'https://example.com/account',
        pageTitle: 'Account Sign In',
        pageStateHash: 'hash123',
        isolatedContext: true as const,
        evidenceCount: 0,
        downloadCount: 0,
      },
      page: mockPage as unknown as Parameters<PlaywrightAdapter['findText']>[0]['page'],
      context: {} as Parameters<PlaywrightAdapter['findText']>[0]['context'],
    };

    const search = await adapter.findText(fakeSession, 'Novel Agent');
    expect(search.outcome).toBe('completed');
    const searchData = search.data as { found: boolean; matchCount: number; snippets: string[] };
    expect(searchData.found).toBe(true);
    expect(searchData.matchCount).toBe(1);
    expect(searchData.snippets[0]).toContain('Novel Agent');

    await expect(adapter.findText(fakeSession, '')).rejects.toThrow(/non-empty/i);

    const meta = await adapter.inspectPageMetadata(fakeSession);
    expect(meta.outcome).toBe('completed');
    const metaData = meta.data as {
      origin: string;
      lang: string;
      canonical: string;
      loginRequired: boolean;
      captchaDetected: boolean;
      authChallengeDetected: boolean;
    };
    expect(metaData.origin).toBe('https://example.com');
    expect(metaData.lang).toBe('en');
    expect(metaData.canonical).toBe('https://example.com/account');
    expect(metaData.loginRequired).toBe(true);
    expect(metaData.captchaDetected).toBe(true);
    expect(metaData.authChallengeDetected).toBe(true);
    expect(meta.flags).toContain('auth_challenge_detected');
  });

  it('keeps GitHub/Cloudflare tokens RAM-only and tracks selected local files honestly', async () => {
    expect(hasGitHubSessionToken()).toBe(false);
    expect(hasCloudflareSessionToken()).toBe(false);

    setGitHubSessionToken('ghp_ram_only_synthetic_token_001');
    setCloudflareSessionToken('cf_ram_only_synthetic_token_001');
    expect(hasGitHubSessionToken()).toBe(true);
    expect(hasCloudflareSessionToken()).toBe(true);

    clearGitHubSessionToken();
    clearCloudflareSessionToken();
    expect(hasGitHubSessionToken()).toBe(false);
    expect(hasCloudflareSessionToken()).toBe(false);

    await registerSelectedLocalFile({
      name: 'notes.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('Milestone 5 local file test'),
    });
    expect(listSelectedLocalFiles().length).toBe(1);
    clearSelectedLocalFiles();
    expect(listSelectedLocalFiles().length).toBe(0);
  });
});
