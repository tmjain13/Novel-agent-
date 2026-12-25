import { JsonSchema } from '../../agent/schemaValidator';

export const GITHUB_LIST_REPOS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    page: { type: 'integer', minimum: 1, maximum: 50 },
    perPage: { type: 'integer', minimum: 1, maximum: 100 },
  },
};

export const GITHUB_REPO_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
  },
};

export const GITHUB_LIST_BRANCHES_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    page: { type: 'integer', minimum: 1, maximum: 50 },
    perPage: { type: 'integer', minimum: 1, maximum: 100 },
  },
};

export const GITHUB_LIST_COMMITS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    sha: { type: 'string', maxLength: 128 },
    perPage: { type: 'integer', minimum: 1, maximum: 50 },
  },
};

export const GITHUB_READ_FILE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo', 'path'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    path: { type: 'string', minLength: 1, maxLength: 512 },
    ref: { type: 'string', maxLength: 128 },
  },
};

export const GITHUB_LIST_ISSUES_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    state: { type: 'string', enum: ['open', 'closed', 'all'] },
    page: { type: 'integer', minimum: 1, maximum: 50 },
    perPage: { type: 'integer', minimum: 1, maximum: 100 },
  },
};

export const GITHUB_CREATE_ISSUE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo', 'title'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    title: { type: 'string', minLength: 1, maxLength: 256 },
    body: { type: 'string', maxLength: 10_000 },
  },
};

export const GITHUB_UPDATE_FILE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo', 'path', 'message', 'content', 'branch', 'expectedSha'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    path: { type: 'string', minLength: 1, maxLength: 512 },
    message: { type: 'string', minLength: 1, maxLength: 500 },
    content: { type: 'string', maxLength: 200_000 },
    branch: { type: 'string', minLength: 1, maxLength: 128 },
    expectedSha: { type: 'string', minLength: 7, maxLength: 64 },
  },
};

export const GITHUB_CREATE_PR_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo', 'title', 'head', 'base'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    title: { type: 'string', minLength: 1, maxLength: 256 },
    head: { type: 'string', minLength: 1, maxLength: 128 },
    base: { type: 'string', minLength: 1, maxLength: 128 },
    body: { type: 'string', maxLength: 10_000 },
  },
};

export const GITHUB_WORKFLOW_RUNS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'repo'],
  properties: {
    owner: { type: 'string', minLength: 1, maxLength: 100 },
    repo: { type: 'string', minLength: 1, maxLength: 100 },
    perPage: { type: 'integer', minimum: 1, maximum: 50 },
  },
};
