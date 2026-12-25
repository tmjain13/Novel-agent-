export interface GitHubConnectorConfig {
  /** Allowed "owner/repo" entries (or empty list to rely solely on per-grant scopes). */
  allowedRepos: string[];
  /** Base GitHub API URL (default: https://api.github.com). */
  apiBaseUrl?: string;
  /** Default branch protection guard: blocks direct pushes/commits to main unless overridden by explicit approval. */
  blockDirectMainWrites?: boolean;
  /** Maximum requests per minute enforced by SlidingWindowRateLimiter. */
  rateLimitPerMinute?: number;
  /** Optional injected fetch implementation for deterministic unit testing. */
  fetchImpl?: typeof fetch;
}

export interface GitHubRepoSummary {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  htmlUrl: string;
  updatedAt: string;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  userLogin: string;
  updatedAt: string;
}

export interface GitHubPullRequestSummary {
  number: number;
  title: string;
  state: string;
  headRef: string;
  baseRef: string;
  htmlUrl: string;
  updatedAt: string;
}

export interface GitHubFileContent {
  path: string;
  sha: string;
  size: number;
  encoding: string;
  content: string;
  htmlUrl: string;
}

export interface GitHubWorkflowRunSummary {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  headBranch: string;
  htmlUrl: string;
  createdAt: string;
}
