export const GRANULAR_SCOPES = [
  'profile:read',
  'capabilities:discover',
  'tasks:submit',
  'tasks:read',
  'github:read',
  'github:write',
  'cloudflare:read',
  'cloudflare:write',
  'drive:read',
  'drive:write',
  'browser:read',
  'browser:interact',
  // Backward-compatible Phase 1 scopes
  'mcp:read',
  'mcp:write',
  'drive:byos',
] as const;

export type NovelOAuthScope = (typeof GRANULAR_SCOPES)[number];

export const VALID_SCOPE_SET = new Set<string>(GRANULAR_SCOPES);

export const MUTATING_SCOPES = new Set<string>([
  'tasks:submit',
  'github:write',
  'cloudflare:write',
  'drive:write',
  'browser:interact',
  'mcp:write',
]);

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  clientUri: string | null;
  redirectUris: string[];
  grantTypes: string[];
  scopes: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post';
  clientKind: 'dcr' | 'cimd' | 'static';
  createdAt: number;
  revokedAt: number | null;
}

export interface AuthorizationCodeRecord {
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scopes: string[];
  resourceAudience: string;
  nonce: string | null;
  familyId: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

export interface OAuthAuthTransactionRecord {
  txHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scopes: string[];
  state: string;
  resourceAudience: string;
  nonce: string | null;
  userId: string | null;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

export interface AccessTokenRecord {
  tokenHash: string;
  familyId: string;
  userId: string;
  clientId: string;
  scopes: string[];
  resourceAudience: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface RefreshFamilyRecord {
  familyId: string;
  userId: string;
  clientId: string;
  scopes: string[];
  resourceAudience: string;
  activeAccessHash: string;
  activeRefreshHash: string;
  usedRefreshHashes: string[];
  encryptedRefreshMeta?: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
}

export interface McpClientGrantRecord {
  grantId: string;
  userId: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  resourceAudience: string;
  grantedAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface ConsentAuditRecord {
  consentId: string;
  userId: string;
  clientId: string;
  scopes: string[];
  decision: 'approved' | 'denied';
  consentVersion: string;
  createdAt: number;
  expiresAt: number;
}

export interface AuditMetadataRecord {
  auditId: string;
  requestId: string;
  userId: string | null;
  clientId: string | null;
  layer: 'user_auth' | 'ai_host' | 'service';
  action: string;
  outcome: string;
  reasonCode: string | null;
  createdAt: number;
}

export interface PendingLocalExecutionRequest {
  requestId: string;
  userId: string;
  clientId: string;
  capabilityId: string;
  reason: string;
  status: 'pending' | 'confirmed' | 'rejected' | 'expired';
  createdAt: number;
  expiresAt: number;
}

export class OAuth21Error extends Error {
  readonly errorCode: string;
  readonly httpStatus: number;

  constructor(errorCode: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'OAuth21Error';
    this.errorCode = errorCode;
    this.httpStatus = httpStatus;
  }
}
