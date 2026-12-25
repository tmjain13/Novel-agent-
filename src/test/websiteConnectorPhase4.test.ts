import { describe, expect, it } from 'vitest';
import { createWebsiteAuditConnector } from '../services/connectors/website/websiteConnector';
import { PermissionTier, RiskLevel, VerificationStatus } from '../services/agent/contracts';
import { ExecutionErrorCode } from '../services/agent/executionErrors';
import { PermissionDecisionOutcome, POLICY_VERSION } from '../services/agent/permissionTypes';

function perm() {
  return {
    decision: PermissionDecisionOutcome.Allow,
    reason: 'test',
    matchedGrant: null,
    requiredPermission: PermissionTier.Read,
    requestedCapability: 'website.audit.test',
    riskLevel: RiskLevel.Low,
    expiresAt: Date.now() + 60_000,
    approvalReference: null,
    policyVersion: POLICY_VERSION,
  };
}

const SAMPLE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <title>Novaka — Local-First Writing Studio</title>
    <meta name="description" content="Write novels locally with smart AI connect." />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta property="og:title" content="Novaka" />
    <link rel="canonical" href="https://novaka.pages.dev/" />
    <script type="application/ld+json">{"@type":"SoftwareApplication"}</script>
  </head>
  <body>
    <a href="#main">Skip</a>
    <main id="main">
      <h1>Novaka</h1>
      <h2>Features</h2>
      <img src="/cover.png" alt="Book cover" />
      <img src="/missing.png" />
      <a href="/about">About</a>
      <a href="/private/admin">Admin</a>
      <a href="https://example.org">External</a>
    </main>
  </body>
</html>`;

describe('Phase 4 — Website & SEO Audit Connector (mocked fetch)', () => {
  it('audits SEO metadata, security headers, robots.txt, and reports honest caveats', async () => {
    const fetchMock = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nDisallow: /private/\nSitemap: https://novaka.pages.dev/sitemap.xml', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return new Response(SAMPLE_HTML, {
        status: 200,
        headers: {
          'content-type': 'text/html',
          'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
          'x-content-type-options': 'nosniff',
          'strict-transport-security': 'max-age=31536000',
        },
      });
    };

    const conn = createWebsiteAuditConnector({
      allowlistHosts: ['novaka.pages.dev'],
      maxPages: 3,
      fetchImpl: fetchMock as typeof fetch,
    });
    await conn.connect();
    const ctrl = new AbortController();

    const res = await conn.execute({
      taskId: 't1',
      stepId: 's1',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'website.audit.audit_site',
      operation: 'audit_site',
      resource: 'site:novaka.pages.dev',
      input: { url: 'https://novaka.pages.dev/', maxPages: 3 },
      permissionDecision: perm(),
      signal: ctrl.signal,
      timeoutMs: 10_000,
      idempotencyKey: 'k1',
    });

    expect(res.envelope.trust).toBe('untrusted');
    const report = res.raw as {
      robotsTxtChecked: boolean;
      sitemapUrls: string[];
      skippedByRobots: string[];
      pagesAudited: number;
      pages: Array<{
        title: string;
        hasJsonLd: boolean;
        images: { total: number; missingAltCount: number };
        securityHeaders: { contentSecurityPolicy: boolean; xContentTypeOptions: boolean };
        honestLimitations: string[];
      }>;
    };
    expect(report.robotsTxtChecked).toBe(true);
    expect(report.sitemapUrls).toEqual(['https://novaka.pages.dev/sitemap.xml']);
    expect(report.skippedByRobots).toContain('https://novaka.pages.dev/private/admin');
    expect(report.pagesAudited).toBe(2); // home + /about
    expect(report.pages[0].title).toContain('Novaka');
    expect(report.pages[0].hasJsonLd).toBe(true);
    expect(report.pages[0].images.missingAltCount).toBe(1);
    expect(report.pages[0].securityHeaders.contentSecurityPolicy).toBe(true);
    expect(report.pages[0].honestLimitations.some((l) => /WCAG/i.test(l))).toBe(true);
    expect(report.pages[0].honestLimitations.some((l) => /Core Web Vitals/i.test(l))).toBe(true);

    const ver = await conn.verify!(
      {
        taskId: 't1',
        stepId: 's1',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'website.audit.audit_site',
        operation: 'audit_site',
        resource: 'site:novaka.pages.dev',
        input: {},
        permissionDecision: perm(),
        signal: ctrl.signal,
        timeoutMs: 10_000,
        idempotencyKey: 'k1',
      },
      res
    );
    expect(ver.outcome).toBe(VerificationStatus.Completed);
  });

  it('blocks SSRF targets (localhost, metadata, private IPs, HTTP, redirect to private IP)', async () => {
    const conn = createWebsiteAuditConnector({
      fetchImpl: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://127.0.0.1/admin' },
        })) as typeof fetch,
    });
    await conn.connect();
    const ctrl = new AbortController();

    for (const badUrl of [
      'http://example.com/',
      'https://localhost:3000/',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/',
      'https://[::1]/',
      'https://2130706433/',
      'https://public-redirect.example.com/',
    ]) {
      await expect(
        conn.execute({
          taskId: 't1',
          stepId: 's1',
          userId: 'u1',
          clientId: 'c1',
          capabilityId: 'website.audit.inspect_page',
          operation: 'inspect_page',
          resource: badUrl,
          input: { url: badUrl },
          permissionDecision: perm(),
          signal: ctrl.signal,
          timeoutMs: 5000,
          idempotencyKey: `k_${badUrl}`,
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });
    }
  });
});
