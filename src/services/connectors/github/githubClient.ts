import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import {
  assertSafeRelativePath,
  redactSecret,
  safeConnectorFetch,
  SlidingWindowRateLimiter,
} from '../shared/networkSecurity';
import { GitHubConnectorConfig } from './githubTypes';

const GITHUB_NAME_RE = /^[A-Za-z0-9._-]+$/;

export function assertValidRepoIdentity(
  owner: string,
  repo: string,
  allowedRepos: string[]
): { owner: string; repo: string; fullName: string } {
  const o = (owner || '').trim();
  const r = (repo || '').trim();
  if (!GITHUB_NAME_RE.test(o) || !GITHUB_NAME_RE.test(r) || o === '.' || o === '..' || r === '.' || r === '..') {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'Invalid GitHub owner or repository name.',
      { retryable: false }
    );
  }
  const fullName = `${o}/${r}`;
  if (allowedRepos.length > 0 && !allowedRepos.some((a) => a.toLowerCase() === fullName.toLowerCase())) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Repository "${fullName}" is not in the configured repository allowlist.`,
      { retryable: false }
    );
  }
  return { owner: o, repo: r, fullName };
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64Utf8(b64: string): string {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Low-level GitHub REST API v2022-11-28 client.
 * - Uses caller-supplied RAM-only token (never stored in storage or logs).
 * - Enforces repository allowlist, path traversal guard, rate limiting, conditional ETag cache,
 *   and explicit error mapping for 401/403/404/409/422/429.
 */
export class GitHubApiClient {
  private readonly apiBaseUrl: string;
  private readonly allowedRepos: string[];
  private readonly blockDirectMainWrites: boolean;
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly fetchImpl?: typeof fetch;
  private readonly etagCache = new Map<string, { etag: string; data: unknown }>();

  constructor(config: GitHubConnectorConfig) {
    this.apiBaseUrl = (config.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
    this.allowedRepos = [...(config.allowedRepos || [])];
    this.blockDirectMainWrites = config.blockDirectMainWrites !== false;
    this.rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute ?? 30, 60_000);
    this.fetchImpl = config.fetchImpl;
  }

  private async request<T>(
    path: string,
    token: string,
    options: {
      method?: string;
      body?: Record<string, unknown>;
      signal?: AbortSignal;
      timeoutMs?: number;
      useConditional?: boolean;
    } = {}
  ): Promise<T> {
    if (!token?.trim()) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'GitHub authentication token is missing (connect with a user-owned fine-grained PAT or GitHub App token).',
        { retryable: false }
      );
    }
    const url = `${this.apiBaseUrl}${path}`;
    const apiHost = new URL(this.apiBaseUrl).hostname;
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token.trim()}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (options.body) {
      headers['Content-Type'] = 'application/json';
    }
    const cacheKey = `${method}:${url}`;
    if (method === 'GET' && options.useConditional && this.etagCache.has(cacheKey)) {
      headers['If-None-Match'] = this.etagCache.get(cacheKey)!.etag;
    }

    const res = await safeConnectorFetch(url, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 15_000,
      maxResponseBytes: 2_000_000,
      allowlistHosts: [apiHost],
      allowCrossOriginRedirect: false,
      secretToRedact: token,
      rateLimiter: this.rateLimiter,
      rateLimitKey: 'github',
      fetchImpl: this.fetchImpl,
    });

    if (res.status === 304 && this.etagCache.has(cacheKey)) {
      return this.etagCache.get(cacheKey)!.data as T;
    }

    if (res.status < 200 || res.status >= 300) {
      const safeErr = redactSecret(res.bodyText, token);
      if (res.status === 401) {
        throw new ExecutionError(ExecutionErrorCode.PERMISSION_EXPIRED, `GitHub 401 Unauthorized: ${safeErr}`, { retryable: false });
      }
      if (res.status === 403) {
        const isRateLimit = res.headers.get('x-ratelimit-remaining') === '0';
        throw new ExecutionError(
          isRateLimit ? ExecutionErrorCode.EXECUTION_TIMEOUT : ExecutionErrorCode.PERMISSION_REQUIRED,
          `GitHub 403 ${isRateLimit ? 'Rate Limited' : 'Forbidden'}: ${safeErr}`,
          { retryable: isRateLimit }
        );
      }
      if (res.status === 404) {
        throw new ExecutionError(ExecutionErrorCode.CAPABILITY_UNAVAILABLE, `GitHub 404 Not Found: ${safeErr}`, { retryable: false });
      }
      if (res.status === 409) {
        throw new ExecutionError(
          ExecutionErrorCode.IDEMPOTENCY_CONFLICT,
          `GitHub 409 Conflict (stale SHA or concurrent update): ${safeErr}`,
          { retryable: false }
        );
      }
      if (res.status === 422) {
        throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, `GitHub 422 Validation Failed: ${safeErr}`, { retryable: false });
      }
      if (res.status === 429) {
        throw new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, `GitHub 429 Rate Limit Exceeded: ${safeErr}`, { retryable: true });
      }
      throw new ExecutionError(
        ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
        `GitHub API error (${res.status}): ${safeErr}`,
        { retryable: res.status >= 500 }
      );
    }

    const parsed = JSON.parse(res.bodyText) as T;
    const etag = res.headers.get('etag');
    if (method === 'GET' && options.useConditional && etag) {
      this.etagCache.set(cacheKey, { etag, data: parsed });
    }
    return parsed;
  }

  async getAuthenticatedUser(token: string, signal?: AbortSignal) {
    return this.request<{ login: string; id: number; html_url: string }>('/user', token, { signal });
  }

  async listRepos(token: string, page = 1, perPage = 30, signal?: AbortSignal) {
    const raw = await this.request<Array<Record<string, unknown>>>(
      `/user/repos?page=${page}&per_page=${perPage}&sort=updated`,
      token,
      { signal, useConditional: true }
    );
    return raw
      .filter((r) => {
        const fn = String(r.full_name || '');
        return this.allowedRepos.length === 0 || this.allowedRepos.some((a) => a.toLowerCase() === fn.toLowerCase());
      })
      .map((r) => ({
        fullName: String(r.full_name || ''),
        owner: String((r.owner as Record<string, unknown> | undefined)?.login || ''),
        name: String(r.name || ''),
        private: Boolean(r.private),
        defaultBranch: String(r.default_branch || 'main'),
        description: r.description ? String(r.description) : null,
        htmlUrl: String(r.html_url || ''),
        updatedAt: String(r.updated_at || ''),
      }));
  }

  async getRepo(token: string, owner: string, repo: string, signal?: AbortSignal) {
    const id = assertValidRepoIdentity(owner, repo, this.allowedRepos);
    return this.request<Record<string, unknown>>(`/repos/${id.owner}/${id.repo}`, token, {
      signal,
      useConditional: true,
    });
  }

  async listBranches(token: string, owner: string, repo: string, page = 1, perPage = 30, signal?: AbortSignal) {
    const id = assertValidRepoIdentity(owner, repo, this.allowedRepos);
    return this.request<Array<Record<string, unknown>>>(
      `/repos/${id.owner}/${id.repo}/branches?page=${page}&per_page=${perPage}`,
      token,
      { signal }
    );
  }

  async listCommits(token: string, owner: string, repo: string, sha?: string, perPage = 20, signal?: AbortSignal) {
    const id = assertValidRepoIdentity(owner, repo, this.allowedRepos);
    const qs = new URLSearchParams({ per_page: String(perPage) });
    if (sha) qs.set('sha', sha);
    return this.request<Array<Record<string, unknown>>>(
      `/repos/${id.owner}/${id.repo}/commits?${qs.toString()}`,
      token,
      { signal }
    );
  }

  async readFile(token: string, owner: string, repo: string, path: string, ref?: string, signal?: AbortSignal) {
    const id = assertValidRepoIdentity(owner, repo, this.allowedRepos);
    const safePath = assertSafeRelativePath(path);
    const qs = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const data = await this.request<Record<string, unknown>>(
      `/repos/${id.owner}/${id.repo}/contents/${safePath.split('/').map(encodeURIComponent).join('/')}${qs}`,
      token,
      { signal, useConditional: true }
    );
    const rawContent = typeof data.content === 'string' ? data.content : '';
    const content = data.encoding === 'base64' ? decodeBase64Utf8(rawContent) : rawContent;
    return {
      path: String(data.path || safePath),
      sha: String(data.sha || ''),
      size: Number(data.size || 0),
      encoding: String(data.encoding || 'utf-8'),
      content,
      htmlUrl: String(data.html_url || ''),
    };
  }

  async listIssues(token: string, owner: string, repo: string, state = 'open', page = 1, perPage = 30, signal?: AbortSignal) {
    const id = assertValidRepoIdentity(owner, repo, this.allowedRepos);
    const raw = await this.request<Array<Record<string, unknown>>>(
      `/repos/${id.owner}/${id.repo}/issues?state=${encodeURIComponent(state)}&page=${page}&per_page=${perPage}`,
      token,
      { signal }
    );
    return raw.map((i) => ({
      number: Number(i.number),
      title: String(i.title || ''),
      state: String(i.state || ''),
      htmlUrl: String(i.html_url || ''),
      userLogin: String((i.user as Record<string, unknown> | undefined)?.login || ''),
      updatedAt: String(i.updated_at || ''),
    }));
  }

  async createIssue(token: string, owner: string, repo: string, title: string, body?: string, signal?: AbortSignal) {
    const id = assertValidRepoIdentity(owner, repo, this.allowedRepos);
    return this.request<Record<string, unknown>>(`/repos/${id.owner}/${id.repo}/issues`, token, {
      method: 'POST',
      body: { title, body: body ?? '' },
      signal,
    });
  }

  async updateFile(
    token: string,
    params: {
      owner: string;
      repo: string;
      path: string;
      message: string;
      content: string;
      branch: string;
      expectedSha: string;
    },
    signal?: AbortSignal
  ) {
    const id = assertValidRepoIdentity(params.owner, params.repo, this.allowedRepos);
    const safePath = assertSafeRelativePath(params.path);
    const normalizedBranch = (params.branch || '').trim().toLowerCase().replace(/^refs\/heads\//, '');
    if (!normalizedBranch || /[\s\x00-\x1f]/.test(params.branch) || params.branch.includes('..')) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Invalid GitHub branch name.', {
        retryable: false,
      });
    }
    if (this.blockDirectMainWrites && (normalizedBranch === 'main' || normalizedBranch === 'master')) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Direct file writes to protected branch "${params.branch.trim()}" are blocked by default. Use a feature branch.`,
        { retryable: false }
      );
    }
    const cleanSha = (params.expectedSha || '').trim();
    if (!/^[0-9a-f]{7,40}$/i.test(cleanSha)) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'expectedSha must be a valid 7–40 character hexadecimal Git SHA.',
        { retryable: false }
      );
    }
    return this.request<Record<string, unknown>>(
      `/repos/${id.owner}/${id.repo}/contents/${safePath.split('/').map(encodeURIComponent).join('/')}`,
      token,
      {
        method: 'PUT',
        body: {
          message: params.message,
          content: encodeBase64Utf8(params.content),
          branch: params.branch.trim(),
          sha: cleanSha,
        },
        signal,
      }
    );
  }

  async createPullRequest(
    token: string,
    params: { owner: string; repo: string; title: string; head: string; base: string; body?: string },
    signal?: AbortSignal
  ) {
    const id = assertValidRepoIdentity(params.owner, params.repo, this.allowedRepos);
    for (const ref of [params.head, params.base]) {
      if (!ref?.trim() || /[\s\x00-\x1f]/.test(ref) || ref.includes('..')) {
        throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Invalid Pull Request branch reference.', {
          retryable: false,
        });
      }
    }
    return this.request<Record<string, unknown>>(`/repos/${id.owner}/${id.repo}/pulls`, token, {
      method: 'POST',
      body: {
        title: params.title,
        head: params.head.trim(),
        base: params.base.trim(),
        body: params.body ?? '',
      },
      signal,
    });
  }

  async listWorkflowRuns(token: string, owner: string, repo: string, perPage = 15, signal?: AbortSignal) {
    const id = assertValidRepoIdentity(owner, repo, this.allowedRepos);
    const res = await this.request<{ workflow_runs?: Array<Record<string, unknown>> }>(
      `/repos/${id.owner}/${id.repo}/actions/runs?per_page=${perPage}`,
      token,
      { signal }
    );
    return (res.workflow_runs || []).map((w) => ({
      id: Number(w.id),
      name: String(w.name || ''),
      status: String(w.status || ''),
      conclusion: w.conclusion ? String(w.conclusion) : null,
      headBranch: String(w.head_branch || ''),
      htmlUrl: String(w.html_url || ''),
      createdAt: String(w.created_at || ''),
    }));
  }
}
