import { JsonSchema } from '../../agent/schemaValidator';

export const CF_EMPTY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {},
};

export const CF_ACCOUNT_ID_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId'],
  properties: {
    accountId: { type: 'string', minLength: 8, maxLength: 64 },
  },
};

export const CF_PAGES_PROJECT_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'projectName'],
  properties: {
    accountId: { type: 'string', minLength: 8, maxLength: 64 },
    projectName: { type: 'string', minLength: 1, maxLength: 100 },
  },
};

export const CF_PAGES_DEPLOYMENTS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'projectName'],
  properties: {
    accountId: { type: 'string', minLength: 8, maxLength: 64 },
    projectName: { type: 'string', minLength: 1, maxLength: 100 },
    page: { type: 'integer', minimum: 1, maximum: 50 },
    perPage: { type: 'integer', minimum: 1, maximum: 50 },
  },
};

export const CF_WORKER_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'scriptName'],
  properties: {
    accountId: { type: 'string', minLength: 8, maxLength: 64 },
    scriptName: { type: 'string', minLength: 1, maxLength: 100 },
  },
};

export const CF_D1_QUERY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'databaseId', 'sql'],
  properties: {
    accountId: { type: 'string', minLength: 8, maxLength: 64 },
    databaseId: { type: 'string', minLength: 8, maxLength: 64 },
    sql: { type: 'string', minLength: 1, maxLength: 2_000 },
    maxRows: { type: 'integer', minimum: 1, maximum: 200 },
  },
};

export const CF_KV_KEYS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'namespaceId'],
  properties: {
    accountId: { type: 'string', minLength: 8, maxLength: 64 },
    namespaceId: { type: 'string', minLength: 8, maxLength: 64 },
    prefix: { type: 'string', maxLength: 120 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    cursor: { type: 'string', maxLength: 512 },
  },
};

export const CF_DEPLOY_DRAFT_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'projectName', 'branch', 'summary'],
  properties: {
    accountId: { type: 'string', minLength: 8, maxLength: 64 },
    projectName: { type: 'string', minLength: 1, maxLength: 100 },
    branch: { type: 'string', minLength: 1, maxLength: 128 },
    summary: { type: 'string', minLength: 1, maxLength: 500 },
  },
};
