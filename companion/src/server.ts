import http from 'node:http';
import { CompanionApprovalBridge } from './approvalBridge.ts';
import { BrowserManager } from './browserManager.ts';
import { CompanionCommandRouter } from './commandRouter.ts';
import { buildCompanionConfig } from './config.ts';
import { EvidenceManager } from './evidenceManager.ts';
import {
  assertLoopbackBindHost,
  CompanionAuthManager,
  CompanionSecurityError,
  isAllowedHostHeader,
  isAllowedOriginHeader,
  sanitizeText,
} from './security.ts';
import { BrowserSessionManager } from './sessionManager.ts';
import { CompanionCommandRequest, CompanionConfig, PairingChallengeView } from './types.ts';

export interface CompanionServerInstance {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly config: CompanionConfig;
  createPairingChallenge(): { view: PairingChallengeView; oneTimeToken: string };
  revokeAllSessions(): Promise<void>;
  shutdown(): Promise<void>;
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  allowedOrigin?: string
): void {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, X-Companion-Session, X-Companion-Timestamp, X-Companion-Nonce, X-Companion-Signature';
  }
  const payload = JSON.stringify(body);
  headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
  res.writeHead(status, headers);
  res.end(payload);
}

async function readBoundedBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(new CompanionSecurityError('BODY_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`, 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => reject(err));
  });
}

/**
 * Starts the hardened loopback-only Local Execution Companion HTTP server.
 * - Binds strictly to 127.0.0.1 / ::1 (refuses 0.0.0.0).
 * - Rejects invalid Host headers (DNS rebinding protection) and unapproved Origins.
 * - No wildcard CORS.
 * - Requires single-use pairing token + explicit user confirmation.
 * - Requires HMAC-SHA256 + timestamp + nonce replay protection on every command.
 */
export async function startCompanionServer(
  overrides: Partial<Omit<CompanionConfig, 'limits'>> & { limits?: Partial<CompanionConfig['limits']> } = {}
): Promise<CompanionServerInstance> {
  const config = buildCompanionConfig(overrides);
  const bindHost = assertLoopbackBindHost(config.host);

  const auth = new CompanionAuthManager({
    pairingTtlMs: config.limits.pairingChallengeTtlMs,
    sessionTtlMs: config.limits.sessionTtlMs,
    timestampSkewMs: config.limits.timestampSkewMs,
    maxNonces: config.limits.maxNonces,
  });

  const evidence = new EvidenceManager({
    maxEvidencePerSession: config.limits.maxEvidencePerSession,
    maxScreenshotBytes: config.limits.maxScreenshotBytes,
    maxDownloadBytes: config.limits.maxDownloadBytes,
    downloadRootDir: config.downloadRootDir,
  });

  const approvalBridge = new CompanionApprovalBridge();

  const sessionManager = new BrowserSessionManager({
    limits: config.limits,
    onSessionClosed: async (sid) => {
      await evidence.cleanupSession(sid);
    },
  });

  const browserManager = new BrowserManager({
    headless: config.headless,
    onBrowserDisconnected: () => {
      void sessionManager.closeAll('crashed');
    },
  });

  const router = new CompanionCommandRouter({
    config,
    browserManager,
    sessionManager,
    evidence,
    approvalBridge,
  });

  let boundPort = config.port;
  let shuttingDown = false;

  const server = http.createServer(async (req, res) => {
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const method = (req.method ?? 'GET').toUpperCase();
    const urlPath = (req.url ?? '/').split('?')[0];

    try {
      // 1. Strict Host header validation (DNS rebinding protection)
      if (!isAllowedHostHeader(req.headers.host, boundPort)) {
        writeJson(res, 403, { error: 'INVALID_HOST', message: 'Forbidden Host header.' });
        return;
      }

      // 2. Strict Origin validation (reject cross-origin / remote origins; no wildcard CORS)
      const originAllowed = isAllowedOriginHeader(rawOrigin, config.allowedPwaOrigins, true);
      if (rawOrigin && !originAllowed) {
        writeJson(res, 403, { error: 'ORIGIN_NOT_ALLOWED', message: 'Origin is not permitted.' });
        return;
      }
      const corsOrigin = rawOrigin && originAllowed ? rawOrigin : undefined;

      // 3. Handle CORS preflight strictly for allowed PWA origins only
      if (method === 'OPTIONS') {
        if (!corsOrigin) {
          writeJson(res, 403, { error: 'ORIGIN_NOT_ALLOWED', message: 'Preflight rejected.' });
          return;
        }
        writeJson(res, 204, {}, corsOrigin);
        return;
      }

      // 4. Health check (read-only metadata only — zero secrets, zero execution)
      if (method === 'GET' && urlPath === '/health') {
        writeJson(
          res,
          200,
          {
            service: 'novel-agent-local-companion',
            version: '1.0.0',
            status: shuttingDown ? 'stopping' : 'running',
            loopbackOnly: true,
            platform: process.platform,
            chromiumAvailable: browserManager.hasChromiumExecutable(),
            allowLocalhostForDev: config.allowLocalhostForDev,
            browserLaunched: browserManager.isLaunched(),
            activeBrowserSessions: sessionManager.listSessions().length,
            activePairedClients: auth.activeSessionCount(),
            activeTasks: router.getActiveTaskCount(),
          },
          corsOrigin
        );
        return;
      }

      // All mutation/control routes require POST + application/json
      if (method !== 'POST') {
        writeJson(res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'Only POST is allowed.' }, corsOrigin);
        return;
      }
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (!contentType.startsWith('application/json')) {
        writeJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }, corsOrigin);
        return;
      }

      const rawBody = await readBoundedBody(req, config.limits.maxRequestBodyBytes);
      let parsedBody: Record<string, unknown>;
      try {
        parsedBody = JSON.parse(rawBody || '{}') as Record<string, unknown>;
      } catch {
        writeJson(res, 400, { error: 'INVALID_JSON', message: 'Invalid JSON request body.' }, corsOrigin);
        return;
      }

      // 5. Pairing confirmation (single-use token + explicit user confirmation)
      if (urlPath === '/v1/pair/confirm') {
        const boundOrigin = rawOrigin || config.allowedPwaOrigins[0] || `http://127.0.0.1:${boundPort}`;
        const result = auth.confirmPairing({
          challengeId: String(parsedBody.challengeId ?? ''),
          oneTimeToken: String(parsedBody.oneTimeToken ?? ''),
          userConfirmed: parsedBody.userConfirmed === true,
          boundOrigin,
        });
        writeJson(res, 200, { ok: true, ...result }, corsOrigin);
        return;
      }

      // 6. Authenticated endpoints require HMAC + timestamp + nonce
      const sessHeader = typeof req.headers['x-companion-session'] === 'string' ? req.headers['x-companion-session'] : undefined;
      const tsHeader = typeof req.headers['x-companion-timestamp'] === 'string' ? req.headers['x-companion-timestamp'] : undefined;
      const nonceHeader = typeof req.headers['x-companion-nonce'] === 'string' ? req.headers['x-companion-nonce'] : undefined;
      const sigHeader = typeof req.headers['x-companion-signature'] === 'string' ? req.headers['x-companion-signature'] : undefined;

      const pairedSession = auth.authenticateRequest({
        sessionId: sessHeader,
        timestamp: tsHeader,
        nonce: nonceHeader,
        signature: sigHeader,
        method,
        path: urlPath,
        rawBody,
        origin: rawOrigin,
      });

      if (urlPath === '/v1/disconnect') {
        auth.revokeSession(pairedSession.companionSessionId);
        if (auth.activeSessionCount() === 0) {
          approvalBridge.clear();
        }
        await sessionManager.closeAll('revoked');
        writeJson(res, 200, { ok: true, disconnected: true }, corsOrigin);
        return;
      }

      if (urlPath === '/v1/stop') {
        writeJson(res, 200, { ok: true, stopping: true }, corsOrigin);
        shuttingDown = true;
        setImmediate(() => {
          void shutdown();
        });
        return;
      }

      if (urlPath === '/v1/command') {
        const cmdReq = parsedBody as unknown as CompanionCommandRequest;
        const result = await router.route(cmdReq);
        const httpStatus = result.ok ? 200 : result.outcome === 'blocked_by_permission' || result.outcome === 'awaiting_approval' ? 403 : result.outcome === 'ambiguous_target' ? 409 : 400;
        writeJson(res, httpStatus, result, corsOrigin);
        return;
      }

      writeJson(res, 404, { error: 'NOT_FOUND', message: 'Unknown companion endpoint.' }, corsOrigin);
    } catch (err) {
      if (err instanceof CompanionSecurityError) {
        writeJson(res, err.httpStatus, { error: err.code, message: err.message }, rawOrigin && isAllowedOriginHeader(rawOrigin, config.allowedPwaOrigins, false) ? rawOrigin : undefined);
        return;
      }
      writeJson(
        res,
        500,
        { error: 'INTERNAL_ERROR', message: sanitizeText(err instanceof Error ? err.message : String(err), 240).text }
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, bindHost, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const baseUrl = `http://${bindHost}:${boundPort}`;

  const shutdown = async () => {
    shuttingDown = true;
    auth.revokeAll();
    approvalBridge.clear();
    await sessionManager.closeAll('closed');
    await browserManager.shutdown();
    await evidence.cleanupAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    host: bindHost,
    port: boundPort,
    baseUrl,
    config,
    createPairingChallenge: () => auth.createPairingChallenge(bindHost, boundPort),
    revokeAllSessions: async () => {
      auth.revokeAll();
      await sessionManager.closeAll('revoked');
    },
    shutdown,
  };
}
