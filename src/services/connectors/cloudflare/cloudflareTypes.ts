export interface CloudflareConnectorConfig {
  /** Optional allowlist of authorized Cloudflare account IDs. */
  allowedAccountIds?: string[];
  /** Optional allowlist of authorized Pages project names (e.g. "novaka" informational). */
  allowedPagesProjects?: string[];
  /** Optional allowlist of authorized D1 database IDs. */
  allowedD1DatabaseIds?: string[];
  /** Base Cloudflare API URL (default: https://api.cloudflare.com/client/v4). */
  apiBaseUrl?: string;
  /** Sliding-window rate limit per minute. */
  rateLimitPerMinute?: number;
  /** Maximum rows returned by read-only D1 queries. */
  maxD1Rows?: number;
  /** Optional injected fetch implementation for unit testing. */
  fetchImpl?: typeof fetch;
}

export interface CloudflareAccountSummary {
  id: string;
  name: string;
  type: string;
  createdOn: string | null;
}

export interface CloudflarePagesProjectSummary {
  name: string;
  subdomain: string;
  productionBranch: string;
  domains: string[];
  latestDeploymentUrl: string | null;
  latestDeploymentStatus: string | null;
}

export interface CloudflareWorkerSummary {
  id: string;
  createdOn: string | null;
  modifiedOn: string | null;
  compatibilityDate: string | null;
}

export interface CloudflareD1DatabaseSummary {
  uuid: string;
  name: string;
  version: string | null;
  numTables: number | null;
  fileSize: number | null;
}

export interface CloudflareKvNamespaceSummary {
  id: string;
  title: string;
}
