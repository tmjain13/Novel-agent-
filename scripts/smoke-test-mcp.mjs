#!/usr/bin/env node
/**
 * Novel Agent — Production Remote MCP & OAuth 2.1 Smoke-Test Script
 *
 * Usage:
 *   WORKER_URL="https://novel-agent-mcp.<subdomain>.workers.dev" \
 *   ALLOWED_ORIGIN="https://novel-agent.pages.dev" \
 *   node scripts/smoke-test-mcp.mjs
 *
 * Optional authenticated end-to-end OAuth 2.1 + MCP check:
 *   FIREBASE_ID_TOKEN="<firebase-id-token>" \
 *   AUTHORIZED_PROJECTS="proj-1" \
 *   DRIVE_ACCESS_TOKEN="<ephemeral-google-drive-token>" \
 *   node scripts/smoke-test-mcp.mjs
 */

import crypto from 'node:crypto';

const WORKER_URL = (process.env.WORKER_URL || '').replace(/\/$/, '');
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://novel-agent.pages.dev';
const FIREBASE_ID_TOKEN = process.env.FIREBASE_ID_TOKEN || '';
const AUTHORIZED_PROJECTS = (process.env.AUTHORIZED_PROJECTS || 'smoke-test-project')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const DRIVE_ACCESS_TOKEN = process.env.DRIVE_ACCESS_TOKEN || '';

if (!WORKER_URL) {
  console.error('ERROR: WORKER_URL environment variable is required.');
  console.error('Example: WORKER_URL="https://novel-agent-mcp.<subdomain>.workers.dev" node scripts/smoke-test-mcp.mjs');
  process.exit(2);
}

let failures = 0;

function pass(name, detail = '') {
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name, detail) {
  failures += 1;
  console.error(`FAIL  ${name} — ${detail}`);
}

function sha256Base64Url(input) {
  return crypto
    .createHash('sha256')
    .update(input)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function main() {
  console.log(`Running Novel Agent MCP smoke test against: ${WORKER_URL}`);
  console.log(`Expected CORS Origin: ${ALLOWED_ORIGIN}\n`);

  // 1. OAuth Protected Resource Metadata (RFC 9728)
  {
    const res = await fetch(`${WORKER_URL}/.well-known/oauth-protected-resource`);
    const json = await res.json().catch(() => null);
    if (res.status === 200 && json?.resource === `${WORKER_URL}/mcp`) {
      pass('Protected Resource Metadata', `resource=${json.resource}`);
    } else {
      fail('Protected Resource Metadata', `status=${res.status}`);
    }
  }

  // 2. OAuth Authorization Server Metadata (RFC 8414, S256 mandatory)
  {
    const res = await fetch(`${WORKER_URL}/.well-known/oauth-authorization-server`);
    const json = await res.json().catch(() => null);
    if (
      res.status === 200 &&
      Array.isArray(json?.code_challenge_methods_supported) &&
      json.code_challenge_methods_supported.includes('S256') &&
      !json.code_challenge_methods_supported.includes('plain')
    ) {
      pass('Authorization Server Metadata', 'S256 enforced');
    } else {
      fail('Authorization Server Metadata', `status=${res.status}, body=${JSON.stringify(json)}`);
    }
  }

  // 3. A2A Discovery Card (honest non-task-execution status)
  {
    const res = await fetch(`${WORKER_URL}/.well-known/agent.json`);
    const json = await res.json().catch(() => null);
    if (res.status === 200 && json?.agentId === 'novel-agent-v1' && json?.supportsTaskExecution === false) {
      pass('A2A Discovery Card', 'supportsTaskExecution=false');
    } else {
      fail('A2A Discovery Card', `status=${res.status}, body=${JSON.stringify(json)}`);
    }
  }

  // 4. Fail-Closed KV & Unauthenticated POST /oauth/authorize check
  {
    const res = await fetch(`${WORKER_URL}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: 'smoke-client', redirect_uri: 'https://app.test/cb', code_challenge: 'x'.repeat(43) }),
    });
    const json = await res.json().catch(() => null);
    if (res.status === 503 && json?.error === 'kv_not_configured') {
      fail('MCP_KV Binding Check', 'Worker returned 503 kv_not_configured — bind a real MCP_KV namespace in wrangler.jsonc');
    } else if (res.status === 401) {
      pass('MCP_KV Bound & Authorize Requires Firebase Auth', 'HTTP 401');
    } else {
      fail('Authorize Auth Check', `Expected 401, got ${res.status} (${JSON.stringify(json)})`);
    }
  }

  // 5. Strict CORS Allowlist Check
  {
    const badCors = await fetch(`${WORKER_URL}/.well-known/oauth-authorization-server`, {
      headers: { Origin: 'https://untrusted-origin-check.invalid' },
    });
    if (badCors.status === 403 && !badCors.headers.get('access-control-allow-origin')) {
      pass('CORS Untrusted Origin Blocked', 'HTTP 403, no ACAO header');
    } else {
      fail('CORS Untrusted Origin Blocked', `status=${badCors.status}, ACAO=${badCors.headers.get('access-control-allow-origin')}`);
    }

    const goodCors = await fetch(`${WORKER_URL}/.well-known/oauth-authorization-server`, {
      headers: { Origin: ALLOWED_ORIGIN },
    });
    if (goodCors.status === 200 && goodCors.headers.get('access-control-allow-origin') === ALLOWED_ORIGIN) {
      pass('CORS Trusted Origin Allowed', ALLOWED_ORIGIN);
    } else {
      fail('CORS Trusted Origin Allowed', `status=${goodCors.status}, ACAO=${goodCors.headers.get('access-control-allow-origin')}`);
    }
  }

  // 6. Unauthenticated /mcp Bearer & WWW-Authenticate Check
  {
    const unauthMcp = await fetch(`${WORKER_URL}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const wwwAuth = unauthMcp.headers.get('www-authenticate') || '';
    if (unauthMcp.status === 401 && wwwAuth.includes('.well-known/oauth-protected-resource')) {
      pass('MCP Requires OAuth Bearer', 'HTTP 401 + RFC 9728 WWW-Authenticate');
    } else {
      fail('MCP Requires OAuth Bearer', `status=${unauthMcp.status}, www-auth=${wwwAuth}`);
    }
  }

  // 7. Optional Authenticated End-to-End OAuth 2.1 PKCE + MCP Lifecycle
  if (FIREBASE_ID_TOKEN) {
    const verifier = 'novel_agent_smoke_verifier_' + crypto.randomBytes(24).toString('hex');
    const challenge = sha256Base64Url(verifier);
    const redirectUri = 'http://localhost:8765/cb';
    const clientId = 'novel-agent-smoke-cli';

    const authRes = await fetch(`${WORKER_URL}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${FIREBASE_ID_TOKEN}`,
      },
      body: JSON.stringify({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'mcp:read',
        authorized_projects: AUTHORIZED_PROJECTS,
      }),
    });
    const authJson = await authRes.json().catch(() => null);
    if (authRes.status !== 200 || !authJson?.code) {
      fail('Authenticated OAuth Authorize', `status=${authRes.status}, body=${JSON.stringify(authJson)}`);
    } else {
      pass('Authenticated OAuth Authorize', 'issued single-use code');

      const tokRes = await fetch(`${WORKER_URL}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authJson.code,
          code_verifier: verifier,
          client_id: clientId,
          redirect_uri: redirectUri,
        }).toString(),
      });
      const tokJson = await tokRes.json().catch(() => null);
      if (tokRes.status !== 200 || !tokJson?.access_token) {
        fail('PKCE Token Exchange', `status=${tokRes.status}`);
      } else {
        pass('PKCE Token Exchange', 'Bearer token issued');
        const at = tokJson.access_token;

        // Initialize + Session ID
        const initRes = await fetch(`${WORKER_URL}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', clientInfo: { name: 'smoke-test', version: '1.0.0' } },
          }),
        });
        const sid = initRes.headers.get('mcp-session-id');
        if (initRes.status === 200 && sid) {
          pass('MCP Initialize', `Mcp-Session-Id=${sid.slice(0, 14)}...`);

          const notifRes = await fetch(`${WORKER_URL}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at}`, 'Mcp-Session-Id': sid },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
          });
          if (notifRes.status === 202) pass('MCP notifications/initialized', 'HTTP 202');
          else fail('MCP notifications/initialized', `status=${notifRes.status}`);

          const listHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${at}`, 'Mcp-Session-Id': sid };
          if (DRIVE_ACCESS_TOKEN) listHeaders['X-BYOS-Drive-Token'] = DRIVE_ACCESS_TOKEN;

          const toolsRes = await fetch(`${WORKER_URL}/mcp`, {
            method: 'POST',
            headers: listHeaders,
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          });
          const toolsJson = await toolsRes.json().catch(() => null);
          const hasWriteTool = (toolsJson?.result?.tools || []).some((t) => t.name === 'update_chapter');
          if (toolsRes.status === 200 && Array.isArray(toolsJson?.result?.tools) && !hasWriteTool) {
            pass('MCP tools/list (Read-Only Default)', `${toolsJson.result.tools.length} read tools exposed`);
          } else {
            fail('MCP tools/list', `status=${toolsRes.status}, hasWriteTool=${hasWriteTool}`);
          }

          if (DRIVE_ACCESS_TOKEN) {
            const projRes = await fetch(`${WORKER_URL}/mcp`, {
              method: 'POST',
              headers: listHeaders,
              body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }),
            });
            const projJson = await projRes.json().catch(() => null);
            if (projRes.status === 200 && !projJson?.result?.isError) {
              pass('MCP Drive BYOS list_projects', 'ephemeral X-BYOS-Drive-Token accepted');
            } else {
              fail('MCP Drive BYOS list_projects', JSON.stringify(projJson));
            }
          }

          const delRes = await fetch(`${WORKER_URL}/mcp`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${at}`, 'Mcp-Session-Id': sid },
          });
          if (delRes.status === 204) pass('MCP DELETE /mcp', 'Session closed (204)');
          else fail('MCP DELETE /mcp', `status=${delRes.status}`);
        } else {
          fail('MCP Initialize', `status=${initRes.status}`);
        }

        // RFC 7009 Revoke
        const revRes = await fetch(`${WORKER_URL}/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: at }).toString(),
        });
        if (revRes.status === 200) pass('OAuth Revoke (RFC 7009)', 'HTTP 200');
        else fail('OAuth Revoke (RFC 7009)', `status=${revRes.status}`);
      }
    }
  } else {
    console.log('\nNOTE  Skipped authenticated PKCE/MCP checks (FIREBASE_ID_TOKEN not provided).');
  }

  console.log(`\nSmoke test complete: ${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('FATAL:', err?.message || err);
  process.exit(1);
});
