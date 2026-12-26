import { ClientIdentityProviderId, ClientUserIdentity } from './identityTypes';

export interface AccountLinkCandidate {
  targetUserId: string;
  provider: Exclude<ClientIdentityProviderId, 'guest'>;
  providerSubject: string;
  email: string | null;
  emailVerified: boolean;
  explicitUserConfirmed: boolean;
}

/**
 * Validates safe account linking on the client before submitting to the Worker.
 * Prevents account takeover via unsafe email-only merging or unconfirmed links.
 */
export function validateAccountLinkRequest(
  currentUser: ClientUserIdentity,
  candidate: AccountLinkCandidate
): { allowed: boolean; reason: string } {
  if (currentUser.isGuest) {
    return {
      allowed: false,
      reason: 'Sign in with a verified remote account before linking additional identity providers.',
    };
  }
  if (currentUser.userId !== candidate.targetUserId) {
    return {
      allowed: false,
      reason: 'Cannot link an identity provider to a different user account.',
    };
  }
  if (!candidate.explicitUserConfirmed) {
    return {
      allowed: false,
      reason: 'Explicit user confirmation is required before linking another identity provider.',
    };
  }
  if (!candidate.providerSubject || !candidate.providerSubject.trim()) {
    return {
      allowed: false,
      reason: 'Provider-issued immutable subject ID is required (email alone is never accepted).',
    };
  }
  if (candidate.email && !candidate.emailVerified) {
    return {
      allowed: false,
      reason: 'Unverified email claims cannot be used to link accounts.',
    };
  }
  if (currentUser.linkedProviders.includes(candidate.provider)) {
    return {
      allowed: false,
      reason: `Provider "${candidate.provider}" is already linked to this account.`,
    };
  }
  return { allowed: true, reason: 'Account link request validated.' };
}
