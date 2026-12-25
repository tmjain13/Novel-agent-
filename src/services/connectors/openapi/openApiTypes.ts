import { RiskLevel } from '../../agent/contracts';
import { CapabilityAccessMode } from '../../agent/permissionTypes';
import { JsonSchema } from '../../agent/schemaValidator';

export type RestAuthConfig =
  | { type: 'none' }
  | { type: 'bearer' }
  | { type: 'apiKeyHeader'; headerName: string };

export interface OpenApiParameterSpec {
  name: string;
  location: 'path' | 'query';
  required: boolean;
  schema: JsonSchema;
  description?: string;
}

export interface ImportedRestOperation {
  operationId: string;
  capabilityId: string;
  method: 'GET' | 'HEAD' | 'OPTIONS' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  summary: string;
  description: string;
  parameters: OpenApiParameterSpec[];
  requestBodySchema: JsonSchema | null;
  inputSchema: JsonSchema;
  accessMode: CapabilityAccessMode;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  reversible: boolean;
  idempotent: boolean;
  tags: string[];
}

export interface ImportedOpenApiSpec {
  specId: string;
  title: string;
  version: string;
  baseUrl: string;
  allowedHost: string;
  operations: ImportedRestOperation[];
  warnings: string[];
}

export interface RestConnectorConfig {
  spec: ImportedOpenApiSpec;
  auth?: RestAuthConfig;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  rateLimitPerMinute?: number;
  fetchImpl?: typeof fetch;
}
