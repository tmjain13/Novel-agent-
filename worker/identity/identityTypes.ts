export type IdentityProviderKind = 'google' | 'github' | 'oidc' | 'guest';

export type AuthorizationLayer = 'user_auth' | 'ai_host' | 'service';

export interface NovelUserRecord {
  userId: string;
  status: 'active' | 'suspended' | 'deleted';
  displayName: string | null;
  primaryEmail: string | null;
  emailVerified: boolean;
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

export interface IdentityLinkRecord {
  linkId: string;
  userId: string;
  provider: IdentityProviderKind;
  /** Provider-issued immutable subject ID (never use email as sole key). */
  providerSubject: string;
  email: string | null;
  emailVerified: boolean;
  linkedAt: number;
  confirmedByUser: boolean;
  revokedAt: number | null;
}

export interface VerifiedExternalIdentity {
  provider: Exclude<IdentityProviderKind, 'guest'>;
  providerSubject: string;
  issuer: string;
  audience: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  nonce?: string;
  issuedAt: number;
  expiresAt: number;
}

export interface UserAuthSession {
  sessionId: string;
  userId: string;
  provider: IdentityProviderKind;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface D1BatchResult<T = Record<string, unknown>> {
  success: boolean;
  results?: T[];
  meta?: { changes?: number };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<Array<D1BatchResult<T>>>;
}
