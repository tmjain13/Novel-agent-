import {
  D1DatabaseLike,
  IdentityLinkRecord,
  IdentityProviderKind,
  NovelUserRecord,
  VerifiedExternalIdentity,
} from './identityTypes.ts';

export class IdentityError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 403) {
    super(message);
    this.name = 'IdentityError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')}`;
}

export interface IdentityStore {
  getUserById(userId: string): Promise<NovelUserRecord | null>;
  findIdentityLink(provider: IdentityProviderKind, providerSubject: string): Promise<IdentityLinkRecord | null>;
  listIdentityLinksForUser(userId: string): Promise<IdentityLinkRecord[]>;
  findOrCreateUserFromVerifiedIdentity(
    identity: VerifiedExternalIdentity,
    now?: number
  ): Promise<{ user: NovelUserRecord; link: IdentityLinkRecord; created: boolean }>;
  linkVerifiedIdentityToUser(input: {
    userId: string;
    identity: VerifiedExternalIdentity;
    explicitUserConfirmed: boolean;
    now?: number;
  }): Promise<IdentityLinkRecord>;
  revokeIdentityLink(userId: string, linkId: string, now?: number): Promise<boolean>;
  revokeUser(userId: string, now?: number): Promise<boolean>;
}

/**
 * In-memory identity store for local tests and dry-run verification.
 * Enforces identical invariants to D1IdentityStore:
 * - Provider + providerSubject is the sole identity key (never email alone).
 * - Unverified emails are never trusted for identity assertions.
 * - Cross-account linking requires explicit user confirmation and rejects conflicts.
 */
export class InMemoryIdentityStore implements IdentityStore {
  private readonly users = new Map<string, NovelUserRecord>();
  private readonly linksById = new Map<string, IdentityLinkRecord>();
  private readonly linkKeyToId = new Map<string, string>();

  private key(provider: IdentityProviderKind, subject: string): string {
    return `${provider}::${subject}`;
  }

  async getUserById(userId: string): Promise<NovelUserRecord | null> {
    const u = this.users.get(userId);
    return u ? { ...u } : null;
  }

  async findIdentityLink(provider: IdentityProviderKind, providerSubject: string): Promise<IdentityLinkRecord | null> {
    const id = this.linkKeyToId.get(this.key(provider, providerSubject));
    if (!id) return null;
    const link = this.linksById.get(id);
    return link && link.revokedAt === null ? { ...link } : null;
  }

  async listIdentityLinksForUser(userId: string): Promise<IdentityLinkRecord[]> {
    return Array.from(this.linksById.values())
      .filter((l) => l.userId === userId && l.revokedAt === null)
      .map((l) => ({ ...l }));
  }

  async findOrCreateUserFromVerifiedIdentity(
    identity: VerifiedExternalIdentity,
    now = Date.now()
  ): Promise<{ user: NovelUserRecord; link: IdentityLinkRecord; created: boolean }> {
    if (!identity.providerSubject || !identity.providerSubject.trim()) {
      throw new IdentityError('MISSING_SUBJECT', 'Verified provider subject ID is required.', 400);
    }
    if (identity.email && !identity.emailVerified) {
      throw new IdentityError('UNVERIFIED_EMAIL', 'Unverified email claims cannot be accepted as proof of identity.', 403);
    }

    const existing = await this.findIdentityLink(identity.provider, identity.providerSubject);
    if (existing) {
      const user = this.users.get(existing.userId);
      if (!user || user.status !== 'active' || user.revokedAt !== null) {
        throw new IdentityError('USER_REVOKED', 'This Novel Agent account has been suspended or revoked.', 403);
      }
      return { user: { ...user }, link: existing, created: false };
    }

    // Never auto-merge accounts by matching email address — prevents account takeover.
    const userId = randomId('usr');
    const user: NovelUserRecord = {
      userId,
      status: 'active',
      displayName: identity.displayName,
      primaryEmail: identity.emailVerified ? identity.email : null,
      emailVerified: Boolean(identity.emailVerified && identity.email),
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
    };
    const link: IdentityLinkRecord = {
      linkId: randomId('lnk'),
      userId,
      provider: identity.provider,
      providerSubject: identity.providerSubject,
      email: identity.emailVerified ? identity.email : null,
      emailVerified: Boolean(identity.emailVerified && identity.email),
      linkedAt: now,
      confirmedByUser: true,
      revokedAt: null,
    };
    this.users.set(userId, user);
    this.linksById.set(link.linkId, link);
    this.linkKeyToId.set(this.key(link.provider, link.providerSubject), link.linkId);
    return { user: { ...user }, link: { ...link }, created: true };
  }

  async linkVerifiedIdentityToUser(input: {
    userId: string;
    identity: VerifiedExternalIdentity;
    explicitUserConfirmed: boolean;
    now?: number;
  }): Promise<IdentityLinkRecord> {
    if (!input.explicitUserConfirmed) {
      throw new IdentityError(
        'LINK_CONFIRMATION_REQUIRED',
        'Explicit user confirmation is required before linking another identity provider.',
        403
      );
    }
    if (input.identity.email && !input.identity.emailVerified) {
      throw new IdentityError('UNVERIFIED_EMAIL', 'Cannot link an identity with an unverified email claim.', 403);
    }
    const user = this.users.get(input.userId);
    if (!user || user.status !== 'active' || user.revokedAt !== null) {
      throw new IdentityError('USER_NOT_FOUND', 'Target Novel Agent account not found or revoked.', 404);
    }
    const existing = await this.findIdentityLink(input.identity.provider, input.identity.providerSubject);
    if (existing) {
      if (existing.userId !== input.userId) {
        throw new IdentityError(
          'IDENTITY_ALREADY_LINKED',
          'This external identity is already linked to a different Novel Agent account.',
          409
        );
      }
      return existing;
    }
    const now = input.now ?? Date.now();
    const link: IdentityLinkRecord = {
      linkId: randomId('lnk'),
      userId: input.userId,
      provider: input.identity.provider,
      providerSubject: input.identity.providerSubject,
      email: input.identity.emailVerified ? input.identity.email : null,
      emailVerified: Boolean(input.identity.emailVerified && input.identity.email),
      linkedAt: now,
      confirmedByUser: true,
      revokedAt: null,
    };
    this.linksById.set(link.linkId, link);
    this.linkKeyToId.set(this.key(link.provider, link.providerSubject), link.linkId);
    user.updatedAt = now;
    return { ...link };
  }

  async revokeIdentityLink(userId: string, linkId: string, now = Date.now()): Promise<boolean> {
    const link = this.linksById.get(linkId);
    if (!link || link.userId !== userId || link.revokedAt !== null) return false;
    link.revokedAt = now;
    this.linkKeyToId.delete(this.key(link.provider, link.providerSubject));
    return true;
  }

  async revokeUser(userId: string, now = Date.now()): Promise<boolean> {
    const user = this.users.get(userId);
    if (!user) return false;
    user.status = 'deleted';
    user.revokedAt = now;
    user.updatedAt = now;
    for (const link of this.linksById.values()) {
      if (link.userId === userId && link.revokedAt === null) {
        link.revokedAt = now;
        this.linkKeyToId.delete(this.key(link.provider, link.providerSubject));
      }
    }
    return true;
  }
}

/**
 * Parameterized Cloudflare D1 Identity Store implementation.
 * Zero string interpolation into SQL — every parameter uses `.bind(...)`.
 */
export class D1IdentityStore implements IdentityStore {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async getUserById(userId: string): Promise<NovelUserRecord | null> {
    const row = await this.db
      .prepare('SELECT user_id, status, display_name, primary_email, email_verified, created_at, updated_at, revoked_at FROM users WHERE user_id = ?')
      .bind(userId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      userId: String(row.user_id),
      status: String(row.status) as NovelUserRecord['status'],
      displayName: row.display_name ? String(row.display_name) : null,
      primaryEmail: row.primary_email ? String(row.primary_email) : null,
      emailVerified: Number(row.email_verified) === 1,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    };
  }

  async findIdentityLink(provider: IdentityProviderKind, providerSubject: string): Promise<IdentityLinkRecord | null> {
    const row = await this.db
      .prepare(
        'SELECT link_id, user_id, provider, provider_subject, email, email_verified, linked_at, confirmed_by_user, revoked_at FROM identity_links WHERE provider = ? AND provider_subject = ? AND revoked_at IS NULL'
      )
      .bind(provider, providerSubject)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      linkId: String(row.link_id),
      userId: String(row.user_id),
      provider: String(row.provider) as IdentityProviderKind,
      providerSubject: String(row.provider_subject),
      email: row.email ? String(row.email) : null,
      emailVerified: Number(row.email_verified) === 1,
      linkedAt: Number(row.linked_at),
      confirmedByUser: Number(row.confirmed_by_user) === 1,
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    };
  }

  async listIdentityLinksForUser(userId: string): Promise<IdentityLinkRecord[]> {
    const { results } = await this.db
      .prepare(
        'SELECT link_id, user_id, provider, provider_subject, email, email_verified, linked_at, confirmed_by_user, revoked_at FROM identity_links WHERE user_id = ? AND revoked_at IS NULL'
      )
      .bind(userId)
      .all<Record<string, unknown>>();
    return results.map((row) => ({
      linkId: String(row.link_id),
      userId: String(row.user_id),
      provider: String(row.provider) as IdentityProviderKind,
      providerSubject: String(row.provider_subject),
      email: row.email ? String(row.email) : null,
      emailVerified: Number(row.email_verified) === 1,
      linkedAt: Number(row.linked_at),
      confirmedByUser: Number(row.confirmed_by_user) === 1,
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    }));
  }

  async findOrCreateUserFromVerifiedIdentity(
    identity: VerifiedExternalIdentity,
    now = Date.now()
  ): Promise<{ user: NovelUserRecord; link: IdentityLinkRecord; created: boolean }> {
    if (!identity.providerSubject || !identity.providerSubject.trim()) {
      throw new IdentityError('MISSING_SUBJECT', 'Verified provider subject ID is required.', 400);
    }
    if (identity.email && !identity.emailVerified) {
      throw new IdentityError('UNVERIFIED_EMAIL', 'Unverified email claims cannot be accepted as proof of identity.', 403);
    }
    const existing = await this.findIdentityLink(identity.provider, identity.providerSubject);
    if (existing) {
      const user = await this.getUserById(existing.userId);
      if (!user || user.status !== 'active' || user.revokedAt !== null) {
        throw new IdentityError('USER_REVOKED', 'This Novel Agent account has been suspended or revoked.', 403);
      }
      return { user, link: existing, created: false };
    }
    const userId = randomId('usr');
    const linkId = randomId('lnk');
    const verifiedEmail = identity.emailVerified ? identity.email : null;
    try {
      await this.db.batch([
        this.db
          .prepare(
            'INSERT INTO users (user_id, status, display_name, primary_email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          )
          .bind(userId, 'active', identity.displayName, verifiedEmail, verifiedEmail ? 1 : 0, now, now),
        this.db
          .prepare(
            'INSERT INTO identity_links (link_id, user_id, provider, provider_subject, email, email_verified, linked_at, confirmed_by_user) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .bind(linkId, userId, identity.provider, identity.providerSubject, verifiedEmail, verifiedEmail ? 1 : 0, now, 1),
      ]);
    } catch (err) {
      // Handle concurrent first-time login race on UNIQUE(provider, provider_subject):
      // batch() rolled back our orphan users row automatically.
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE|constraint/i.test(msg)) {
        const winnerLink = await this.findIdentityLink(identity.provider, identity.providerSubject);
        if (winnerLink) {
          const winnerUser = await this.getUserById(winnerLink.userId);
          if (!winnerUser || winnerUser.status !== 'active' || winnerUser.revokedAt !== null) {
            throw new IdentityError('USER_REVOKED', 'This Novel Agent account has been suspended or revoked.', 403);
          }
          return { user: winnerUser, link: winnerLink, created: false };
        }
      }
      throw err;
    }
    return {
      user: {
        userId,
        status: 'active',
        displayName: identity.displayName,
        primaryEmail: verifiedEmail,
        emailVerified: Boolean(verifiedEmail),
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      },
      link: {
        linkId,
        userId,
        provider: identity.provider,
        providerSubject: identity.providerSubject,
        email: verifiedEmail,
        emailVerified: Boolean(verifiedEmail),
        linkedAt: now,
        confirmedByUser: true,
        revokedAt: null,
      },
      created: true,
    };
  }

  async linkVerifiedIdentityToUser(input: {
    userId: string;
    identity: VerifiedExternalIdentity;
    explicitUserConfirmed: boolean;
    now?: number;
  }): Promise<IdentityLinkRecord> {
    if (!input.explicitUserConfirmed) {
      throw new IdentityError('LINK_CONFIRMATION_REQUIRED', 'Explicit user confirmation is required before linking.', 403);
    }
    if (input.identity.email && !input.identity.emailVerified) {
      throw new IdentityError('UNVERIFIED_EMAIL', 'Cannot link an identity with an unverified email claim.', 403);
    }
    const user = await this.getUserById(input.userId);
    if (!user || user.status !== 'active' || user.revokedAt !== null) {
      throw new IdentityError('USER_NOT_FOUND', 'Target account not found or revoked.', 404);
    }
    const existing = await this.findIdentityLink(input.identity.provider, input.identity.providerSubject);
    if (existing) {
      if (existing.userId !== input.userId) {
        throw new IdentityError('IDENTITY_ALREADY_LINKED', 'External identity belongs to another account.', 409);
      }
      return existing;
    }
    const now = input.now ?? Date.now();
    const linkId = randomId('lnk');
    const verifiedEmail = input.identity.emailVerified ? input.identity.email : null;
    await this.db
      .prepare(
        'INSERT INTO identity_links (link_id, user_id, provider, provider_subject, email, email_verified, linked_at, confirmed_by_user) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(linkId, input.userId, input.identity.provider, input.identity.providerSubject, verifiedEmail, verifiedEmail ? 1 : 0, now, 1)
      .run();
    return {
      linkId,
      userId: input.userId,
      provider: input.identity.provider,
      providerSubject: input.identity.providerSubject,
      email: verifiedEmail,
      emailVerified: Boolean(verifiedEmail),
      linkedAt: now,
      confirmedByUser: true,
      revokedAt: null,
    };
  }

  async revokeIdentityLink(userId: string, linkId: string, now = Date.now()): Promise<boolean> {
    await this.db
      .prepare('UPDATE identity_links SET revoked_at = ? WHERE link_id = ? AND user_id = ? AND revoked_at IS NULL')
      .bind(now, linkId, userId)
      .run();
    return true;
  }

  async revokeUser(userId: string, now = Date.now()): Promise<boolean> {
    await this.db
      .prepare('UPDATE users SET status = ?, revoked_at = ?, updated_at = ? WHERE user_id = ?')
      .bind('deleted', now, now, userId)
      .run();
    await this.db
      .prepare('UPDATE identity_links SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .bind(now, userId)
      .run();
    return true;
  }
}
