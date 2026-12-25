export interface PageSeoAuditResult {
  url: string;
  httpStatus: number;
  title: string | null;
  titleLength: number;
  metaDescription: string | null;
  metaDescriptionLength: number;
  canonical: string | null;
  robotsMeta: string | null;
  viewportMeta: string | null;
  openGraphTags: Record<string, string>;
  hasJsonLd: boolean;
  headings: {
    h1Count: number;
    h2Count: number;
    h3Count: number;
    h1Samples: string[];
  };
  links: {
    total: number;
    internalCount: number;
    externalCount: number;
    internalSamples: string[];
  };
  images: {
    total: number;
    missingAltCount: number;
  };
  accessibilityIndicators: {
    htmlLang: string | null;
    hasMainLandmark: boolean;
    hasSkipLink: boolean;
    note: string;
  };
  securityHeaders: {
    contentSecurityPolicy: boolean;
    strictTransportSecurity: boolean;
    xContentTypeOptions: boolean;
    xFrameOptionsOrFrameAncestors: boolean;
    referrerPolicy: boolean;
    permissionsPolicy: boolean;
  };
  issues: string[];
  honestLimitations: string[];
}

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripTags(html: string): string {
  return decodeBasicEntities(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function getAttr(tag: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const m = tag.match(re);
  if (!m) return null;
  return decodeBasicEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
}

/**
 * Pure deterministic HTML + HTTP header SEO analyzer.
 * Works identically in browsers and Node Vitest (no jsdom required).
 * Never claims full WCAG compliance or real Core Web Vitals without valid field/lab measurements.
 */
export function analyzeHtmlForSeo(
  url: string,
  httpStatus: number,
  html: string,
  headers: Headers
): PageSeoAuditResult {
  let pageOrigin = '';
  try {
    pageOrigin = new URL(url).origin;
  } catch {
    pageOrigin = '';
  }

  // Strip scripts/styles so regex inspection doesn't match JS strings as markup
  const cleanedForStructure = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  const hasJsonLd = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>/i.test(html);

  const titleMatch = cleanedForStructure.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) || null : null;

  const metaTags = cleanedForStructure.match(/<meta\b[^>]*>/gi) || [];
  let metaDescription: string | null = null;
  let robotsMeta: string | null = null;
  let viewportMeta: string | null = null;
  const openGraphTags: Record<string, string> = {};

  for (const tag of metaTags) {
    const name = (getAttr(tag, 'name') || '').toLowerCase();
    const prop = (getAttr(tag, 'property') || '').toLowerCase();
    const content = getAttr(tag, 'content');
    if (content === null) continue;
    if (name === 'description' && !metaDescription) metaDescription = content;
    if (name === 'robots' && !robotsMeta) robotsMeta = content;
    if (name === 'viewport' && !viewportMeta) viewportMeta = content;
    if (prop.startsWith('og:')) openGraphTags[prop] = content.slice(0, 300);
  }

  let canonical: string | null = null;
  const linkTags = cleanedForStructure.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    const rel = (getAttr(tag, 'rel') || '').toLowerCase();
    if (rel === 'canonical') {
      canonical = getAttr(tag, 'href');
      break;
    }
  }

  const h1Matches = [...cleanedForStructure.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const h2Matches = [...cleanedForStructure.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)];
  const h3Matches = [...cleanedForStructure.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi)];
  const h1Samples = h1Matches.map((m) => stripTags(m[1]).slice(0, 120)).filter(Boolean).slice(0, 5);

  const anchorTags = cleanedForStructure.match(/<a\b[^>]*>/gi) || [];
  const internalSet = new Set<string>();
  let externalCount = 0;
  let hasSkipLink = false;
  for (const tag of anchorTags) {
    const href = getAttr(tag, 'href');
    if (!href) continue;
    if (href.startsWith('#main') || href.startsWith('#content')) {
      hasSkipLink = true;
      continue;
    }
    if (href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) continue;
    try {
      const resolved = new URL(href, url);
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') continue;
      if (pageOrigin && resolved.origin === pageOrigin) {
        internalSet.add(resolved.toString().split('#')[0]);
      } else {
        externalCount++;
      }
    } catch {
      // ignore malformed href
    }
  }

  const imgTags = cleanedForStructure.match(/<img\b[^>]*>/gi) || [];
  let missingAltCount = 0;
  for (const tag of imgTags) {
    const alt = getAttr(tag, 'alt');
    if (alt === null) missingAltCount++;
  }

  const htmlTagMatch = html.match(/<html\b[^>]*>/i);
  const htmlLang = htmlTagMatch ? getAttr(htmlTagMatch[0], 'lang') : null;
  const hasMainLandmark = /<main\b|role\s*=\s*["']main["']/i.test(cleanedForStructure);

  const csp = headers.get('content-security-policy') || '';
  const securityHeaders = {
    contentSecurityPolicy: csp.length > 0,
    strictTransportSecurity: Boolean(headers.get('strict-transport-security')),
    xContentTypeOptions: (headers.get('x-content-type-options') || '').toLowerCase().includes('nosniff'),
    xFrameOptionsOrFrameAncestors:
      Boolean(headers.get('x-frame-options')) || /frame-ancestors/i.test(csp),
    referrerPolicy: Boolean(headers.get('referrer-policy')),
    permissionsPolicy: Boolean(headers.get('permissions-policy')),
  };

  const issues: string[] = [];
  if (httpStatus >= 400) issues.push(`HTTP error status ${httpStatus}.`);
  if (!title) issues.push('Missing <title> tag.');
  else if (title.length < 10 || title.length > 70) {
    issues.push(`Title length (${title.length}) outside typical 10–70 character range.`);
  }
  if (!metaDescription) issues.push('Missing meta description.');
  if (!canonical) issues.push('Missing canonical link tag.');
  if (!viewportMeta) issues.push('Missing viewport meta tag.');
  if (h1Matches.length === 0) issues.push('No <h1> heading detected.');
  if (h1Matches.length > 1) issues.push(`Multiple <h1> headings detected (${h1Matches.length}).`);
  if (missingAltCount > 0) issues.push(`${missingAltCount} <img> element(s) missing alt attribute.`);
  if (!htmlLang) issues.push('Missing lang attribute on <html>.');
  if (!securityHeaders.contentSecurityPolicy) issues.push('Missing Content-Security-Policy header.');
  if (!securityHeaders.xContentTypeOptions) issues.push('Missing X-Content-Type-Options: nosniff header.');

  return {
    url,
    httpStatus,
    title,
    titleLength: title ? title.length : 0,
    metaDescription,
    metaDescriptionLength: metaDescription ? metaDescription.length : 0,
    canonical,
    robotsMeta,
    viewportMeta,
    openGraphTags,
    hasJsonLd,
    headings: {
      h1Count: h1Matches.length,
      h2Count: h2Matches.length,
      h3Count: h3Matches.length,
      h1Samples,
    },
    links: {
      total: internalSet.size + externalCount,
      internalCount: internalSet.size,
      externalCount,
      internalSamples: Array.from(internalSet).slice(0, 20),
    },
    images: {
      total: imgTags.length,
      missingAltCount,
    },
    accessibilityIndicators: {
      htmlLang,
      hasMainLandmark,
      hasSkipLink,
      note: 'Automated HTML indicators only — NOT a full WCAG compliance certification.',
    },
    securityHeaders,
    issues,
    honestLimitations: [
      'Static HTML & HTTP header inspection only; client-side JS-rendered DOM is not executed.',
      'Does NOT claim full WCAG accessibility compliance.',
      'Does NOT report real Core Web Vitals (LCP/INP/CLS) without valid field/lab measurements.',
      'Browser CORS policies may block direct client-side fetches to third-party domains.',
    ],
  };
}
