import {
  safeConnectorFetch,
  SlidingWindowRateLimiter,
  validateExternalUrl,
} from '../shared/networkSecurity';
import { analyzeHtmlForSeo, PageSeoAuditResult } from './seoAnalyzer';

export interface WebsiteAuditConfig {
  allowlistHosts?: string[];
  maxPages?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  rateLimitPerMinute?: number;
  fetchImpl?: typeof fetch;
}

export interface SiteAuditReport {
  startUrl: string;
  host: string;
  robotsTxtChecked: boolean;
  robotsTxtStatus: number | null;
  robotsTxtDisallowPaths: string[];
  sitemapUrls: string[];
  pagesAudited: number;
  pages: PageSeoAuditResult[];
  skippedByRobots: string[];
  caveats: string[];
}

function parseRobotsTxt(text: string): { disallow: string[]; sitemaps: string[] } {
  const disallow: string[] = [];
  const sitemaps: string[] = [];
  let inGlobalAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      inGlobalAgent = val === '*';
    } else if (key === 'disallow' && inGlobalAgent && val) {
      disallow.push(val);
    } else if (key === 'sitemap' && val) {
      sitemaps.push(val);
    }
  }
  return { disallow: disallow.slice(0, 50), sitemaps: sitemaps.slice(0, 10) };
}

function isDisallowedByRobots(urlStr: string, disallowPrefixes: string[]): boolean {
  try {
    const pathname = new URL(urlStr).pathname;
    return disallowPrefixes.some((p) => p !== '' && pathname.startsWith(p));
  } catch {
    return false;
  }
}

export class WebsiteInspector {
  private readonly allowlistHosts: string[];
  private readonly maxPages: number;
  private readonly maxResponseBytes: number;
  private readonly timeoutMs: number;
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly fetchImpl?: typeof fetch;

  constructor(config: WebsiteAuditConfig = {}) {
    this.allowlistHosts = [...(config.allowlistHosts || [])];
    this.maxPages = Math.max(1, Math.min(config.maxPages ?? 5, 10));
    this.maxResponseBytes = Math.max(10_000, Math.min(config.maxResponseBytes ?? 500_000, 1_000_000));
    this.timeoutMs = Math.max(1_000, Math.min(config.timeoutMs ?? 12_000, 20_000));
    this.rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute ?? 15, 60_000);
    this.fetchImpl = config.fetchImpl;
  }

  async inspectPage(rawUrl: string, signal?: AbortSignal): Promise<PageSeoAuditResult> {
    const parsed = validateExternalUrl(rawUrl, {
      allowlistHosts: this.allowlistHosts,
      requireHttps: true,
    });
    const hostAllowlist = this.allowlistHosts.length > 0 ? this.allowlistHosts : [parsed.hostname];
    const res = await safeConnectorFetch(parsed.toString(), {
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml' },
      signal,
      timeoutMs: this.timeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      maxRedirects: 3,
      allowlistHosts: hostAllowlist,
      allowCrossOriginRedirect: false,
      rateLimiter: this.rateLimiter,
      rateLimitKey: `web:${parsed.hostname}`,
      fetchImpl: this.fetchImpl,
    });
    return analyzeHtmlForSeo(res.url, res.status, res.bodyText, res.headers);
  }

  async auditSite(rawStartUrl: string, maxPagesOverride?: number, signal?: AbortSignal): Promise<SiteAuditReport> {
    const start = validateExternalUrl(rawStartUrl, {
      allowlistHosts: this.allowlistHosts,
      requireHttps: true,
    });
    const hostAllowlist = this.allowlistHosts.length > 0 ? this.allowlistHosts : [start.hostname];
    const limit = Math.max(1, Math.min(maxPagesOverride ?? this.maxPages, this.maxPages));

    let robotsTxtChecked = false;
    let robotsTxtStatus: number | null = null;
    let disallow: string[] = [];
    let sitemaps: string[] = [];

    try {
      const robotsRes = await safeConnectorFetch(`${start.origin}/robots.txt`, {
        method: 'GET',
        headers: { Accept: 'text/plain' },
        signal,
        timeoutMs: Math.min(this.timeoutMs, 8_000),
        maxResponseBytes: 100_000,
        allowlistHosts: hostAllowlist,
        allowCrossOriginRedirect: false,
        rateLimiter: this.rateLimiter,
        rateLimitKey: `web:${start.hostname}`,
        fetchImpl: this.fetchImpl,
      });
      robotsTxtChecked = true;
      robotsTxtStatus = robotsRes.status;
      if (robotsRes.status >= 200 && robotsRes.status < 300) {
        const parsedRobots = parseRobotsTxt(robotsRes.bodyText);
        disallow = parsedRobots.disallow;
        sitemaps = parsedRobots.sitemaps;
      }
    } catch {
      robotsTxtChecked = false;
    }

    const queue: string[] = [start.toString()];
    const visited = new Set<string>();
    const pages: PageSeoAuditResult[] = [];
    const skippedByRobots: string[] = [];

    while (queue.length > 0 && pages.length < limit) {
      const current = queue.shift()!;
      const norm = current.split('#')[0];
      if (visited.has(norm)) continue;
      visited.add(norm);

      if (isDisallowedByRobots(norm, disallow)) {
        skippedByRobots.push(norm);
        continue;
      }

      const audit = await this.inspectPage(norm, signal);
      pages.push(audit);

      for (const link of audit.links.internalSamples) {
        if (!visited.has(link) && queue.length + pages.length < limit * 2) {
          queue.push(link);
        }
      }
    }

    return {
      startUrl: start.toString(),
      host: start.hostname,
      robotsTxtChecked,
      robotsTxtStatus,
      robotsTxtDisallowPaths: disallow,
      sitemapUrls: sitemaps,
      pagesAudited: pages.length,
      pages,
      skippedByRobots,
      caveats: [
        'All fetched website content is wrapped in an untrusted envelope.',
        'Does NOT claim full WCAG compliance or real Core Web Vitals.',
        'Static HTML inspection only; JS-rendered SPAs require headless browser tooling (see Browser Automation assessment).',
      ],
    };
  }
}
