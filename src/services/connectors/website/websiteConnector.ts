import {
  ConnectorAuthStatus,
  ConnectorCapabilitySpec,
  ConnectorStatus,
  UniversalConnector,
} from '../../agent/connectorTypes';
import { RiskLevel, VerificationStatus } from '../../agent/contracts';
import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
} from '../../agent/permissionTypes';
import { wrapUntrustedToolOutput } from '../../agent/toolSanitizer';
import { WebsiteAuditConfig, WebsiteInspector } from './websiteInspector';

export const WEBSITE_CONNECTOR_ID = 'website.audit';
export const WEBSITE_NAMESPACE = 'website.audit';

const WEBSITE_CAPABILITIES: ConnectorCapabilitySpec[] = [
  {
    id: `${WEBSITE_NAMESPACE}.inspect_page`,
    name: 'Inspect Page SEO & Headers',
    description: 'Fetch a single allowlisted HTTPS page and inspect title, meta description, canonical, headings, links, alt text, OG/JSON-LD, and security headers.',
    version: '1.0.0',
    category: 'website',
    operation: 'inspect_page',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', minLength: 8, maxLength: 512 },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['website:read'],
    requiresAuthentication: false,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'website_http_audit_check',
    availability: CapabilityAvailability.Available,
    limitations: [
      'Static HTML/header audit only; does NOT claim full WCAG compliance or real Core Web Vitals.',
      'Private/localhost/metadata URLs and cross-origin redirects are blocked.',
    ],
    tags: ['website', 'seo', 'headers', 'audit', 'read'],
  },
  {
    id: `${WEBSITE_NAMESPACE}.audit_site`,
    name: 'Audit Website (Bounded + robots.txt)',
    description: 'Inspect robots.txt, sitemaps, and up to a bounded set of same-origin HTTPS pages for SEO and security-header indicators.',
    version: '1.0.0',
    category: 'website',
    operation: 'audit_site',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', minLength: 8, maxLength: 512 },
        maxPages: { type: 'integer', minimum: 1, maximum: 10 },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['website:read'],
    requiresAuthentication: false,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 30_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'website_http_audit_check',
    availability: CapabilityAvailability.Available,
    limitations: [
      'Strictly respects robots.txt Disallow directives and page/size/rate limits.',
      'Client-side JS rendering requires future headless browser companion support.',
    ],
    tags: ['website', 'seo', 'crawl', 'audit', 'read'],
  },
];

export function createWebsiteAuditConnector(config: WebsiteAuditConfig = {}): UniversalConnector {
  const inspector = new WebsiteInspector(config);
  let connected = false;

  return {
    connectorId: WEBSITE_CONNECTOR_ID,
    name: 'Website & SEO Audit Connector',
    version: '1.0.0',
    provider: 'Web Fetch (SSRF-Hardened)',
    namespace: WEBSITE_NAMESPACE,
    trusted: false,
    executionEnvironment: CapabilityExecutionEnvironment.ExternalService,
    capabilities: WEBSITE_CAPABILITIES,
    limitations: [
      'SSRF-hardened HTTPS-only fetch with redirect validation and host allowlisting.',
      'Does NOT claim full WCAG compliance or real Core Web Vitals.',
      'All retrieved website content is marked untrusted to mitigate prompt injection.',
    ],
    getAuthenticationStatus() {
      return ConnectorAuthStatus.NotRequired;
    },
    async initialize() {},
    async healthCheck() {
      return {
        connectorId: WEBSITE_CONNECTOR_ID,
        healthy: connected,
        status: connected ? ConnectorStatus.Connected : ConnectorStatus.Disconnected,
        authenticationStatus: ConnectorAuthStatus.NotRequired,
        checkedAt: Date.now(),
        message: connected
          ? 'Website & SEO Audit connector ready (SSRF-hardened, HTTPS-only).'
          : 'Website & SEO Audit connector is disconnected.',
      };
    },
    async connect() {
      connected = true;
      return this.healthCheck();
    },
    async disconnect() {
      connected = false;
    },
    async execute(req) {
      if (!connected) {
        throw new ExecutionError(
          ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
          'Website Audit connector is disconnected.',
          { retryable: false }
        );
      }
      let raw: unknown;
      switch (req.operation) {
        case 'inspect_page':
          raw = await inspector.inspectPage(String(req.input.url), req.signal);
          break;
        case 'audit_site':
          raw = await inspector.auditSite(
            String(req.input.url),
            req.input.maxPages !== undefined ? Number(req.input.maxPages) : undefined,
            req.signal
          );
          break;
        default:
          throw new ExecutionError(
            ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
            `Unsupported website audit operation "${req.operation}".`,
            { retryable: false }
          );
      }
      const wrapped = wrapUntrustedToolOutput(`website.audit:${req.operation}`, raw);
      return { raw, envelope: wrapped.envelope, schemaValid: wrapped.schemaValid };
    },
    async verify(req, result) {
      return {
        outcome: result.schemaValid ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
        method: 'website_http_audit_check',
        evidenceRefs: [`connector:${WEBSITE_CONNECTOR_ID}`, `op:${req.operation}`],
        explanation: `Completed SSRF-hardened website audit "${req.operation}" in untrusted envelope.`,
      };
    },
    async dispose() {
      connected = false;
    },
  };
}
