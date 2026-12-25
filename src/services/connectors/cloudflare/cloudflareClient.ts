import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import {
  redactSecret,
  safeConnectorFetch,
  SlidingWindowRateLimiter,
} from '../shared/networkSecurity';
import {
  CloudflareAccountSummary,
  CloudflareConnectorConfig,
  CloudflareD1DatabaseSummary,
  CloudflareKvNamespaceSummary,
  CloudflarePagesProjectSummary,
  CloudflareWorkerSummary,
} from './cloudflareTypes';

const CF_ID_RE = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_SQL_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ANALYZE|LOAD_EXTENSION)\b/i;

const READ_ONLY_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'database_list',
  'compile_options',
  'collation_list',
  'integrity_check',
  'quick_check',
  'table_list',
]);

/**
 * Strict read-only SQL validator for D1 inspection.
 * Allows only a single SELECT, EXPLAIN, or explicitly allowlisted read-only PRAGMA query.
 */
export function assertReadOnlyD1Sql(sql: string): string {
  const trimmed = (sql || '').trim();
  if (!trimmed) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'SQL query cannot be empty.', {
      retryable: false,
    });
  }
  // Remove trailing single semicolon for statement-count check
  const withoutTrailingSemi = trimmed.endsWith(';') ? trimmed.slice(0, -1).trim() : trimmed;
  if (withoutTrailingSemi.includes(';')) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      'Multiple SQL statements are blocked in read-only D1 inspection.',
      { retryable: false }
    );
  }
  // Strip SQL comments before keyword validation to prevent obfuscation
  const stripped = withoutTrailingSemi
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();

  if (!/^(SELECT|EXPLAIN|PRAGMA)\b/i.test(stripped)) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      'Only read-only SELECT, EXPLAIN, or PRAGMA inspection queries are allowed.',
      { retryable: false }
    );
  }
  if (/^PRAGMA\b/i.test(stripped)) {
    if (stripped.includes('=')) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Mutating PRAGMA assignments are blocked in read-only D1 inspection.',
        { retryable: false }
      );
    }
    const pragmaMatch = stripped.match(/^PRAGMA\s+(?:[A-Za-z_][\w]*\.)?([A-Za-z_][\w]*)/i);
    const pragmaName = pragmaMatch ? pragmaMatch[1].toLowerCase() : '';
    if (!READ_ONLY_PRAGMAS.has(pragmaName)) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `PRAGMA "${pragmaName || 'unknown'}" is not in the read-only inspection allowlist.`,
        { retryable: false }
      );
    }
  }
  if (FORBIDDEN_SQL_RE.test(stripped)) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      'Mutating or administrative SQL keyword blocked in read-only D1 inspection.',
      { retryable: false }
    );
  }
  return withoutTrailingSemi;
}

interface CloudflareEnvelope<T> {
  success: boolean;
  result: T;
  errors?: Array<{ code?: number; message?: string }>;
  result_info?: { page?: number; per_page?: number; total_count?: number; cursor?: string };
}

/**
 * Low-level Cloudflare REST API v4 client.
 * - Uses RAM-only caller-supplied API token (never stored in storage or logs).
 * - Enforces account, Pages project, and D1 database allowlists.
 * - Read-only D1 query enforcement prevents mutating SQL.
 * - Informational note: "novaka" / "https://novaka.pages.dev" is the production Pages project;
 *   this client never automatically triggers production deploys.
 */
export class CloudflareApiClient {
  private readonly apiBaseUrl: string;
  private readonly allowedAccountIds: string[];
  private readonly allowedPagesProjects: string[];
  private readonly allowedD1DatabaseIds: string[];
  private readonly maxD1Rows: number;
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly fetchImpl?: typeof fetch;

  constructor(config: CloudflareConnectorConfig = {}) {
    this.apiBaseUrl = (config.apiBaseUrl || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
    this.allowedAccountIds = [...(config.allowedAccountIds || [])];
    this.allowedPagesProjects = [...(config.allowedPagesProjects || [])];
    this.allowedD1DatabaseIds = [...(config.allowedD1DatabaseIds || [])];
    this.maxD1Rows = Math.max(1, Math.min(config.maxD1Rows ?? 100, 200));
    this.rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute ?? 30, 60_000);
    this.fetchImpl = config.fetchImpl;
  }

  private assertId(value: string, label: string, allowlist: string[]): string {
    const clean = (value || '').trim();
    if (!CF_ID_RE.test(clean)) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, `Invalid Cloudflare ${label}.`, {
        retryable: false,
      });
    }
    if (allowlist.length > 0 && !allowlist.some((a) => a.toLowerCase() === clean.toLowerCase())) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Cloudflare ${label} "${clean}" is not in the configured allowlist.`,
        { retryable: false }
      );
    }
    return clean;
  }

  private async request<T>(
    path: string,
    token: string,
    options: { method?: string; body?: Record<string, unknown>; signal?: AbortSignal } = {}
  ): Promise<CloudflareEnvelope<T>> {
    if (!token?.trim()) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Cloudflare API token is missing (connect with a user-owned scoped token stored in RAM only).',
        { retryable: false }
      );
    }
    const url = `${this.apiBaseUrl}${path}`;
    const apiHost = new URL(this.apiBaseUrl).hostname;
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${token.trim()}`,
    };
    if (options.body) headers['Content-Type'] = 'application/json';

    const res = await safeConnectorFetch(url, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
      timeoutMs: 15_000,
      maxResponseBytes: 2_000_000,
      allowlistHosts: [apiHost],
      allowCrossOriginRedirect: false,
      secretToRedact: token,
      rateLimiter: this.rateLimiter,
      rateLimitKey: 'cloudflare',
      fetchImpl: this.fetchImpl,
    });

    if (res.status === 401) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_EXPIRED,
        `Cloudflare 401 Unauthorized: ${redactSecret(res.bodyText, token)}`,
        { retryable: false }
      );
    }
    if (res.status === 403) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Cloudflare 403 Forbidden: ${redactSecret(res.bodyText, token)}`,
        { retryable: false }
      );
    }
    if (res.status === 404) {
      throw new ExecutionError(
        ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        `Cloudflare 404 Not Found: ${redactSecret(res.bodyText, token)}`,
        { retryable: false }
      );
    }
    if (res.status === 429) {
      throw new ExecutionError(
        ExecutionErrorCode.EXECUTION_TIMEOUT,
        `Cloudflare 429 Rate Limit Exceeded: ${redactSecret(res.bodyText, token)}`,
        { retryable: true }
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ExecutionError(
        ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
        `Cloudflare API error (${res.status}): ${redactSecret(res.bodyText, token)}`,
        { retryable: res.status >= 500 }
      );
    }

    const parsed = JSON.parse(res.bodyText) as CloudflareEnvelope<T>;
    if (!parsed || parsed.success === false) {
      const msg = (parsed?.errors || []).map((e) => e.message || String(e.code)).join('; ') || 'API returned success=false';
      throw new ExecutionError(
        ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
        `Cloudflare API rejected request: ${redactSecret(msg, token)}`,
        { retryable: false }
      );
    }
    return parsed;
  }

  async verifyToken(token: string, signal?: AbortSignal): Promise<{ id: string; status: string }> {
    const env = await this.request<{ id?: string; status?: string }>('/user/tokens/verify', token, { signal });
    return {
      id: String(env.result?.id || 'verified'),
      status: String(env.result?.status || 'active'),
    };
  }

  async listAccounts(token: string, signal?: AbortSignal): Promise<CloudflareAccountSummary[]> {
    const env = await this.request<Array<Record<string, unknown>>>('/accounts?per_page=50', token, { signal });
    return (env.result || [])
      .filter((a) => {
        const id = String(a.id || '');
        return this.allowedAccountIds.length === 0 || this.allowedAccountIds.some((x) => x.toLowerCase() === id.toLowerCase());
      })
      .map((a) => ({
        id: String(a.id || ''),
        name: String(a.name || ''),
        type: String(a.type || 'standard'),
        createdOn: a.created_on ? String(a.created_on) : null,
      }));
  }

  async getAccount(token: string, accountId: string, signal?: AbortSignal): Promise<CloudflareAccountSummary> {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const env = await this.request<Record<string, unknown>>(`/accounts/${encodeURIComponent(id)}`, token, { signal });
    const a = env.result || {};
    return {
      id: String(a.id || id),
      name: String(a.name || ''),
      type: String(a.type || 'standard'),
      createdOn: a.created_on ? String(a.created_on) : null,
    };
  }

  async listPagesProjects(token: string, accountId: string, signal?: AbortSignal): Promise<CloudflarePagesProjectSummary[]> {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const env = await this.request<Array<Record<string, unknown>>>(
      `/accounts/${encodeURIComponent(id)}/pages/projects`,
      token,
      { signal }
    );
    return (env.result || [])
      .filter((p) => {
        const name = String(p.name || '');
        return (
          this.allowedPagesProjects.length === 0 ||
          this.allowedPagesProjects.some((x) => x.toLowerCase() === name.toLowerCase())
        );
      })
      .map((p) => this.mapPagesProject(p));
  }

  async getPagesProject(
    token: string,
    accountId: string,
    projectName: string,
    signal?: AbortSignal
  ): Promise<CloudflarePagesProjectSummary> {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const proj = this.assertId(projectName, 'projectName', this.allowedPagesProjects);
    const env = await this.request<Record<string, unknown>>(
      `/accounts/${encodeURIComponent(id)}/pages/projects/${encodeURIComponent(proj)}`,
      token,
      { signal }
    );
    return this.mapPagesProject(env.result || {});
  }

  async listPagesDeployments(
    token: string,
    accountId: string,
    projectName: string,
    page = 1,
    perPage = 15,
    signal?: AbortSignal
  ) {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const proj = this.assertId(projectName, 'projectName', this.allowedPagesProjects);
    const env = await this.request<Array<Record<string, unknown>>>(
      `/accounts/${encodeURIComponent(id)}/pages/projects/${encodeURIComponent(proj)}/deployments?page=${page}&per_page=${perPage}`,
      token,
      { signal }
    );
    return (env.result || []).map((d) => ({
      id: String(d.id || ''),
      environment: String(d.environment || ''),
      url: d.url ? String(d.url) : null,
      branch: String((d.deployment_trigger as Record<string, unknown> | undefined)?.metadata ? ((d.deployment_trigger as Record<string, unknown>).metadata as Record<string, unknown>).branch || '' : ''),
      createdOn: d.created_on ? String(d.created_on) : null,
      latestStageStatus: String((d.latest_stage as Record<string, unknown> | undefined)?.status || ''),
    }));
  }

  async listWorkers(token: string, accountId: string, signal?: AbortSignal): Promise<CloudflareWorkerSummary[]> {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const env = await this.request<Array<Record<string, unknown>>>(
      `/accounts/${encodeURIComponent(id)}/workers/scripts`,
      token,
      { signal }
    );
    return (env.result || []).map((w) => ({
      id: String(w.id || ''),
      createdOn: w.created_on ? String(w.created_on) : null,
      modifiedOn: w.modified_on ? String(w.modified_on) : null,
      compatibilityDate: w.compatibility_date ? String(w.compatibility_date) : null,
    }));
  }

  async getWorkerMetadata(token: string, accountId: string, scriptName: string, signal?: AbortSignal) {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const name = this.assertId(scriptName, 'scriptName', []);
    const env = await this.request<Record<string, unknown>>(
      `/accounts/${encodeURIComponent(id)}/workers/scripts/${encodeURIComponent(name)}/settings`,
      token,
      { signal }
    );
    const r = env.result || {};
    // Strip any potential secret/plain_text binding values defensively
    const bindings = Array.isArray(r.bindings)
      ? r.bindings.map((b) => {
          const item = b as Record<string, unknown>;
          return {
            name: String(item.name || ''),
            type: String(item.type || ''),
          };
        })
      : [];
    return {
      scriptName: name,
      compatibilityDate: r.compatibility_date ? String(r.compatibility_date) : null,
      bindings,
    };
  }

  async listD1Databases(token: string, accountId: string, signal?: AbortSignal): Promise<CloudflareD1DatabaseSummary[]> {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const env = await this.request<Array<Record<string, unknown>>>(
      `/accounts/${encodeURIComponent(id)}/d1/database`,
      token,
      { signal }
    );
    return (env.result || [])
      .filter((db) => {
        const uuid = String(db.uuid || '');
        return this.allowedD1DatabaseIds.length === 0 || this.allowedD1DatabaseIds.some((x) => x.toLowerCase() === uuid.toLowerCase());
      })
      .map((db) => ({
        uuid: String(db.uuid || ''),
        name: String(db.name || ''),
        version: db.version ? String(db.version) : null,
        numTables: typeof db.num_tables === 'number' ? db.num_tables : null,
        fileSize: typeof db.file_size === 'number' ? db.file_size : null,
      }));
  }

  async queryD1ReadOnly(
    token: string,
    accountId: string,
    databaseId: string,
    sql: string,
    maxRows?: number,
    signal?: AbortSignal
  ) {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const dbId = this.assertId(databaseId, 'databaseId', this.allowedD1DatabaseIds);
    const safeSql = assertReadOnlyD1Sql(sql);
    const rowLimit = Math.max(1, Math.min(maxRows ?? this.maxD1Rows, this.maxD1Rows));

    const env = await this.request<Array<{ results?: unknown[]; success?: boolean; meta?: Record<string, unknown> }>>(
      `/accounts/${encodeURIComponent(id)}/d1/database/${encodeURIComponent(dbId)}/query`,
      token,
      {
        method: 'POST',
        body: { sql: safeSql },
        signal,
      }
    );
    const first = env.result?.[0];
    const rows = Array.isArray(first?.results) ? first.results : [];
    return {
      databaseId: dbId,
      rowCount: rows.length,
      truncated: rows.length > rowLimit,
      rows: rows.slice(0, rowLimit),
      meta: first?.meta ?? {},
    };
  }

  async listKvNamespaces(token: string, accountId: string, signal?: AbortSignal): Promise<CloudflareKvNamespaceSummary[]> {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const env = await this.request<Array<Record<string, unknown>>>(
      `/accounts/${encodeURIComponent(id)}/storage/kv/namespaces?per_page=50`,
      token,
      { signal }
    );
    return (env.result || []).map((ns) => ({
      id: String(ns.id || ''),
      title: String(ns.title || ''),
    }));
  }

  async listKvKeys(
    token: string,
    accountId: string,
    namespaceId: string,
    options: { prefix?: string; limit?: number; cursor?: string } = {},
    signal?: AbortSignal
  ) {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const nsId = this.assertId(namespaceId, 'namespaceId', []);
    const qs = new URLSearchParams({
      limit: String(Math.max(1, Math.min(options.limit ?? 50, 100))),
    });
    if (options.prefix) qs.set('prefix', options.prefix);
    if (options.cursor) qs.set('cursor', options.cursor);

    const env = await this.request<Array<{ name?: string; expiration?: number }>>(
      `/accounts/${encodeURIComponent(id)}/storage/kv/namespaces/${encodeURIComponent(nsId)}/keys?${qs.toString()}`,
      token,
      { signal }
    );
    return {
      namespaceId: nsId,
      keys: (env.result || []).map((k) => ({
        name: String(k.name || ''),
        expiration: typeof k.expiration === 'number' ? k.expiration : null,
      })),
      cursor: env.result_info?.cursor ?? null,
    };
  }

  /**
   * Prepares a non-executing deployment draft summary for human review.
   * Never triggers live production deployments automatically.
   */
  preparePagesDeploymentDraft(accountId: string, projectName: string, branch: string, summary: string) {
    const id = this.assertId(accountId, 'accountId', this.allowedAccountIds);
    const proj = this.assertId(projectName, 'projectName', this.allowedPagesProjects);
    return {
      status: 'draft_prepared_not_deployed',
      accountId: id,
      projectName: proj,
      branch: branch.trim(),
      summary: summary.trim(),
      productionDeployExecuted: false,
      note: 'Production deployments to Cloudflare Pages require separate explicit release authorization.',
    };
  }

  private mapPagesProject(p: Record<string, unknown>): CloudflarePagesProjectSummary {
    const latest = p.latest_deployment as Record<string, unknown> | undefined;
    const stage = latest?.latest_stage as Record<string, unknown> | undefined;
    return {
      name: String(p.name || ''),
      subdomain: String(p.subdomain || ''),
      productionBranch: String(p.production_branch || 'main'),
      domains: Array.isArray(p.domains) ? p.domains.map((d) => String(d)) : [],
      latestDeploymentUrl: latest?.url ? String(latest.url) : null,
      latestDeploymentStatus: stage?.status ? String(stage.status) : null,
    };
  }
}
