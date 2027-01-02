import { describe, expect, it } from 'vitest';
import { NovelOAuth21Server } from '../../worker/oauth/oauthServer';
import {
  decryptBlobAesGcm,
  encryptBlobAesGcm,
  InMemoryOAuthStorage,
  sha256Base64Url,
} from '../../worker/oauth/oauthStorage';
import { OAuth21Error } from '../../worker/oauth/oauthTypes';

async function expectOAuthCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Expected OAuth21Error(${expectedCode})`);
  } catch (err) {
    expect(err).toBeInstanceOf(OAuth21Error);
    expect((err as OAuth21Error).errorCode).toBe(expectedCode);
  }
}

describe('Phase 5.2 — Cloudflare OAuth 2.1 Authorization Server', () => {
  it('publishes RFC 8414 & RFC 9728 metadata with PKCE S256 and granular scopes', () => {
    const server = new NovelOAuth21Server({
      storage: new InMemoryOAuthStorage(),
      issuer: 'https://mcp.example.com',
    });
    const prm = server.getProtectedResourceMetadata();
    expect(prm.resource).toBe('https://mcp.example.com/v2/mcp');
    expect(prm.authorization_servers).toEqual(['https://mcp.example.com']);
    expect(prm.scopes_supported).toContain('capabilities:discover');

    const asm = server.getAuthorizationServerMetadata();
    expect(asm.code_challenge_methods_supported).toEqual(['S256']);
    expect(asm.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(asm.registration_endpoint).toBe('https://mcp.example.com/v2/oauth/register');
    expect(asm.client_id_metadata_document_supported).toBe(false);
  });

  it('enforces strict redirect URI and grant validation during Dynamic Client Registration', async () => {
    const server = new NovelOAuth21Server({
      storage: new InMemoryOAuthStorage(),
      issuer: 'https://mcp.example.com',
    });

    // Rejects wildcard, fragment, non-HTTPS remote, and password grant
    await expectOAuthCode(
      server.registerClient({ client_name: 'Bad', redirect_uris: ['https://app.example.com/*'] }),
      'invalid_redirect_uri'
    );
    await expectOAuthCode(
      server.registerClient({ client_name: 'Bad', redirect_uris: ['https://app.example.com/cb#frag'] }),
      'invalid_redirect_uri'
    );
    await expectOAuthCode(
      server.registerClient({ client_name: 'Bad', redirect_uris: ['http://evil.example.com/cb'] }),
      'invalid_redirect_uri'
    );
    await expectOAuthCode(
      server.registerClient({ client_name: 'Bad', redirect_uris: ['https://app.example.com/cb'], grant_types: ['password'] }),
      'invalid_client_metadata'
    );

    const ok = await server.registerClient({
      client_name: 'ChatGPT Test Client',
      client_uri: 'https://chatgpt.com',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      scope: 'profile:read capabilities:discover tasks:read',
    });
    expect(ok.clientId).toMatch(/^nvc_cli_/);
    expect(ok.tokenEndpointAuthMethod).toBe('none');
  });

  it('enforces PKCE S256, CSRF consent, audience binding, single-use auth code replay revocation, and refresh rotation/reuse detection', async () => {
    let now = 1_000_000;
    const storage = new InMemoryOAuthStorage();
    const keyBytes = new Uint8Array(32);
    crypto.getRandomValues(keyBytes);
    const encKey = btoa(String.fromCharCode(...keyBytes));

    const server = new NovelOAuth21Server({
      storage,
      issuer: 'https://mcp.example.com',
      tokenEncryptionKey: encKey,
      now: () => now,
    });

    const client = await server.registerClient({
      client_name: 'MCP Client',
      redirect_uris: ['https://client.example.com/oauth/callback'],
      scope: 'profile:read capabilities:discover tasks:read',
    });

    const verifier = 'a'.repeat(48);
    const challenge = await sha256Base64Url(verifier);

    // Rejects PKCE downgrade (plain)
    await expectOAuthCode(
      server.prepareConsentScreen({
        clientId: client.clientId,
        redirectUri: client.redirectUris[0],
        responseType: 'code',
        codeChallenge: challenge,
        codeChallengeMethod: 'plain',
        scope: 'profile:read',
        state: 'state_123456',
        userId: 'usr_1',
      }),
      'invalid_request'
    );

    // Rejects open redirect mismatch
    await expectOAuthCode(
      server.prepareConsentScreen({
        clientId: client.clientId,
        redirectUri: 'https://evil.example.com/steal',
        responseType: 'code',
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        scope: 'profile:read',
        state: 'state_123456',
        userId: 'usr_1',
      }),
      'invalid_redirect_uri'
    );

    // Rejects wrong audience
    await expectOAuthCode(
      server.prepareConsentScreen({
        clientId: client.clientId,
        redirectUri: client.redirectUris[0],
        responseType: 'code',
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        scope: 'profile:read',
        state: 'state_123456',
        resource: 'https://other-api.example.com',
        userId: 'usr_1',
      }),
      'invalid_target'
    );

    // Valid consent screen -> missing CSRF rejected -> denied consent rejected
    const consent = await server.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read capabilities:discover',
      state: 'state_123456',
      userId: 'usr_1',
    });

    await expectOAuthCode(
      server.approveAuthorization({
        userId: 'usr_1',
        userConfirmed: true,
        csrfToken: 'bad_csrf',
        clientId: client.clientId,
        redirectUri: client.redirectUris[0],
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        scope: 'profile:read capabilities:discover',
        state: 'state_123456',
      }),
      'invalid_csrf'
    );

    await expectOAuthCode(
      server.approveAuthorization({
        userId: 'usr_1',
        userConfirmed: false,
        csrfToken: consent.csrfToken,
        clientId: client.clientId,
        redirectUri: client.redirectUris[0],
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        scope: 'profile:read capabilities:discover',
        state: 'state_123456',
      }),
      'access_denied'
    );

    // Fresh CSRF -> approve
    const consent2 = await server.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read capabilities:discover',
      state: 'state_abcdef',
      userId: 'usr_1',
    });

    const authz = await server.approveAuthorization({
      userId: 'usr_1',
      userConfirmed: true,
      csrfToken: consent2.csrfToken,
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read capabilities:discover',
      state: 'state_abcdef',
    });

    // Rejects wrong PKCE verifier
    await expectOAuthCode(
      server.exchangeToken({
        grant_type: 'authorization_code',
        code: authz.code,
        redirect_uri: client.redirectUris[0],
        client_id: client.clientId,
        code_verifier: 'b'.repeat(48),
      }),
      'invalid_grant'
    );

    // Password grant strictly blocked
    await expectOAuthCode(server.exchangeToken({ grant_type: 'password' }), 'unsupported_grant_type');

    // Valid exchange
    const tokens1 = await server.exchangeToken({
      grant_type: 'authorization_code',
      code: authz.code,
      redirect_uri: client.redirectUris[0],
      client_id: client.clientId,
      code_verifier: verifier,
    });
    expect(tokens1.access_token).toMatch(/^nvc_at_/);
    expect(tokens1.refresh_token).toMatch(/^nvc_rt_/);

    // Token validation succeeds with right audience and scope, rejects wrong audience/scope
    const ctx = await server.validateAccessToken(tokens1.access_token, 'https://mcp.example.com/v2/mcp', 'profile:read');
    expect(ctx.userId).toBe('usr_1');
    await expectOAuthCode(
      server.validateAccessToken(tokens1.access_token, 'https://wrong.example.com/v2/mcp'),
      'invalid_audience'
    );
    await expectOAuthCode(
      server.validateAccessToken(tokens1.access_token, 'https://mcp.example.com/v2/mcp', 'github:write'),
      'insufficient_scope'
    );

    // Refresh token rotation succeeds and revokes previous access token
    const tokens2 = await server.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: tokens1.refresh_token,
      client_id: client.clientId,
    });
    expect(tokens2.access_token).not.toBe(tokens1.access_token);
    await expectOAuthCode(server.validateAccessToken(tokens1.access_token), 'invalid_token');

    // Reusing the old rotated refresh token revokes the entire token family!
    await expectOAuthCode(
      server.exchangeToken({
        grant_type: 'refresh_token',
        refresh_token: tokens1.refresh_token,
        client_id: client.clientId,
      }),
      'invalid_grant'
    );
    await expectOAuthCode(server.validateAccessToken(tokens2.access_token), 'invalid_token');

    // Verify AES-256-GCM envelope encryption helper
    const enc = await encryptBlobAesGcm('{"secret":"ok"}', encKey);
    expect(enc).toMatch(/^v1\./);
    expect(await decryptBlobAesGcm(enc, encKey)).toBe('{"secret":"ok"}');

    // Replayed authorization code fails
    await expectOAuthCode(
      server.exchangeToken({
        grant_type: 'authorization_code',
        code: authz.code,
        redirect_uri: client.redirectUris[0],
        client_id: client.clientId,
        code_verifier: verifier,
      }),
      'invalid_grant'
    );
  });

  it('rejects expired access tokens and supports explicit revocation', async () => {
    let now = 2_000_000;
    const server = new NovelOAuth21Server({
      storage: new InMemoryOAuthStorage(),
      issuer: 'https://mcp.example.com',
      now: () => now,
    });
    const client = await server.registerClient({
      client_name: 'Revoke Test',
      redirect_uris: ['https://client.example.com/cb'],
      scope: 'profile:read',
    });
    const verifier = 'v'.repeat(48);
    const challenge = await sha256Base64Url(verifier);
    const consent = await server.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_xyz_123',
      userId: 'usr_rev',
    });
    const authz = await server.approveAuthorization({
      userId: 'usr_rev',
      userConfirmed: true,
      csrfToken: consent.csrfToken,
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_xyz_123',
    });
    const tokens = await server.exchangeToken({
      grant_type: 'authorization_code',
      code: authz.code,
      redirect_uri: client.redirectUris[0],
      client_id: client.clientId,
      code_verifier: verifier,
    });

    // Advance past 15m TTL
    now += 16 * 60 * 1000;
    await expectOAuthCode(server.validateAccessToken(tokens.access_token), 'invalid_token');

    // Reset clock and explicitly revoke
    now = 2_000_000;
    expect((await server.revokeToken(tokens.access_token)).revoked).toBe(true);
    await expectOAuthCode(server.validateAccessToken(tokens.access_token), 'invalid_token');
  });

  it('rejects non-none token_endpoint_auth_method during DCR and blocks revoked clients at token exchange', async () => {
    let now = 3_000_000;
    const storage = new InMemoryOAuthStorage();
    const server = new NovelOAuth21Server({
      storage,
      issuer: 'https://mcp.example.com',
      now: () => now,
    });

    await expectOAuthCode(
      server.registerClient({
        client_name: 'Bad Auth Method Basic',
        redirect_uris: ['https://app.example.com/cb'],
        token_endpoint_auth_method: 'client_secret_basic',
      }),
      'invalid_client_metadata'
    );
    await expectOAuthCode(
      server.registerClient({
        client_name: 'Bad Auth Method Post',
        redirect_uris: ['https://app.example.com/cb'],
        token_endpoint_auth_method: 'client_secret_post',
      }),
      'invalid_client_metadata'
    );

    const client = await server.registerClient({
      client_name: 'Revokable Client',
      redirect_uris: ['https://revokable.example.com/cb'],
      scope: 'profile:read',
      token_endpoint_auth_method: 'none',
    });

    const verifier = 'r'.repeat(48);
    const challenge = await sha256Base64Url(verifier);
    const consent1 = await server.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_rev_1',
      userId: 'usr_cli_rev',
    });
    const authz1 = await server.approveAuthorization({
      userId: 'usr_cli_rev',
      userConfirmed: true,
      csrfToken: consent1.csrfToken,
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_rev_1',
    });
    const tokens = await server.exchangeToken({
      grant_type: 'authorization_code',
      code: authz1.code,
      redirect_uri: client.redirectUris[0],
      client_id: client.clientId,
      code_verifier: verifier,
    });

    // Issue a second authorization code BEFORE revoking the client
    const consent2 = await server.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_rev_2',
      userId: 'usr_cli_rev',
    });
    const authz2 = await server.approveAuthorization({
      userId: 'usr_cli_rev',
      userConfirmed: true,
      csrfToken: consent2.csrfToken,
      clientId: client.clientId,
      redirectUri: client.redirectUris[0],
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_rev_2',
    });

    // Revoke the registered client
    await storage.saveClient({ ...client, revokedAt: now });

    // Revoked client cannot exchange pending authorization code
    await expectOAuthCode(
      server.exchangeToken({
        grant_type: 'authorization_code',
        code: authz2.code,
        redirect_uri: client.redirectUris[0],
        client_id: client.clientId,
        code_verifier: verifier,
      }),
      'invalid_client'
    );

    // Revoked client cannot refresh tokens, and the refresh family is revoked
    await expectOAuthCode(
      server.exchangeToken({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.clientId,
      }),
      'invalid_client'
    );
    await expectOAuthCode(server.validateAccessToken(tokens.access_token), 'invalid_token');
  });
});
