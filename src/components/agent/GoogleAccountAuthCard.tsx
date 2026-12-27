import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  WifiOff,
} from 'lucide-react';
import { useAuthSession } from '../../hooks/useAuthSession';
import { AuthService } from '../../services/identity/authService';
import {
  initializeGoogleIdentityClient,
  renderGoogleSignInButton,
} from '../../services/identity/googleIdentityClient';
import {
  AUTH_MESSAGES,
  AuthLocale,
  getSavedAuthLocale,
  saveAuthLocale,
} from '../../services/identity/i18n';
import { IdentityManager } from '../../services/identity/identityManager';

interface GoogleAccountAuthCardProps {
  authService?: AuthService;
  identityManager?: IdentityManager;
  onIdentityChanged?: () => void;
}

export const GoogleAccountAuthCard: React.FC<GoogleAccountAuthCardProps> = ({
  authService,
  identityManager,
  onIdentityChanged,
}) => {
  const auth = useAuthSession({ authService, identityManager });
  const [locale, setLocale] = useState<AuthLocale>(() => getSavedAuthLocale());
  const [confirmLogoutOpen, setConfirmLogoutOpen] = useState(false);
  const [gisButtonReady, setGisButtonReady] = useState(false);
  const gisButtonRef = useRef<HTMLDivElement | null>(null);
  const activeNonceRef = useRef<string | null>(null);
  const t = AUTH_MESSAGES[locale];
  const pendingOAuthTx = (() => {
    if (typeof window === 'undefined') return null;
    try {
      const tx = new URLSearchParams(window.location.search).get('oauth_tx') ?? '';
      return /^nvtx_[A-Za-z0-9\-_]{16,128}$/.test(tx) ? tx : null;
    } catch {
      return null;
    }
  })();

  const handleSetLocale = (next: AuthLocale) => {
    setLocale(next);
    saveAuthLocale(next);
  };

  // Notify parent container when identity changes (e.g., to refresh 3-layer badges)
  useEffect(() => {
    onIdentityChanged?.();
  }, [auth.flowState, auth.user.userId, onIdentityChanged]);

  // Lazily render the official Google Sign-In button ONLY when configured & signed out/expired
  useEffect(() => {
    let cancelled = false;
    setGisButtonReady(false);

    const shouldRender =
      auth.configStatus.ready &&
      !auth.isOffline &&
      (auth.flowState === 'unauthenticated' || auth.flowState === 'session_expired' || auth.flowState === 'error');

    if (!shouldRender || !gisButtonRef.current) {
      return () => {
        cancelled = true;
      };
    }

    const clientId = authService?.getGoogleClientId() ??
      ((import.meta as { env?: Record<string, string | undefined> }).env?.VITE_GOOGLE_CLIENT_ID ?? '').trim();

    if (!clientId) return () => {};

    void (async () => {
      const nonce = await auth.prepareGoogleButtonNonce();
      if (cancelled || !nonce || !gisButtonRef.current) return;
      activeNonceRef.current = nonce;
      try {
        await initializeGoogleIdentityClient({
          clientId,
          nonce,
          onCredential: (idToken) => {
            const boundNonce = activeNonceRef.current;
            activeNonceRef.current = null;
            if (boundNonce) {
              void auth.completeGoogleButtonSignIn(idToken, boundNonce);
            }
          },
        });
        if (!cancelled && gisButtonRef.current) {
          const ok = renderGoogleSignInButton(gisButtonRef.current, {
            theme: 'outline',
            size: 'large',
            text: auth.flowState === 'session_expired' ? 'continue_with' : 'signin_with',
            locale: locale === 'hi' ? 'hi' : 'en',
          });
          setGisButtonReady(ok);
        }
      } catch {
        // Fallback button remains available; CSP or network may block GIS script.
        if (!cancelled) setGisButtonReady(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.configStatus.ready, auth.flowState, auth.isOffline, locale]);

  const badge = (() => {
    switch (auth.flowState) {
      case 'authenticated':
        return { label: t.signedInBadge, cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' };
      case 'authenticating':
        return { label: t.authenticatingBadge, cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' };
      case 'session_expired':
        return { label: t.sessionExpiredBadge, cls: 'bg-amber-500/15 text-amber-800 dark:text-amber-300' };
      case 'service_unavailable':
        return { label: t.unavailableBadge, cls: 'bg-amber-500/15 text-amber-800 dark:text-amber-300' };
      case 'configuration_missing':
        return { label: t.configMissingBadge, cls: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300' };
      case 'initializing':
        return { label: t.initializingBadge, cls: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300' };
      case 'error':
        return { label: t.errorPrefix, cls: 'bg-red-500/15 text-red-700 dark:text-red-300' };
      default:
        return { label: t.localGuestActive, cls: 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300' };
    }
  })();

  const formattedExpiry = auth.session
    ? new Date(auth.session.expiresAt).toLocaleString(locale === 'hi' ? 'hi-IN' : 'en-US')
    : '';

  return (
    <section
      aria-labelledby="novel-google-auth-heading"
      className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/40 space-y-3"
    >
      {/* Header + EN/HI Toggle */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 id="novel-google-auth-heading" className="text-sm font-semibold flex items-center gap-1.5">
              <UserCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>{t.title}</span>
            </h4>
            <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
              {t.optionalBadge}
            </span>
            <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${badge.cls}`}>
              {badge.label}
            </span>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">{t.subtitle}</p>
        </div>

        <div
          className="inline-flex rounded-lg border border-zinc-200 dark:border-zinc-700 overflow-hidden shrink-0"
          role="group"
          aria-label={t.languageLabel}
        >
          <button
            type="button"
            onClick={() => handleSetLocale('en')}
            aria-pressed={locale === 'en'}
            className={`min-h-[36px] px-2.5 text-[11px] font-medium transition-colors ${
              locale === 'en'
                ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
          >
            EN
          </button>
          <button
            type="button"
            onClick={() => handleSetLocale('hi')}
            aria-pressed={locale === 'hi'}
            className={`min-h-[36px] px-2.5 text-[11px] font-medium transition-colors ${
              locale === 'hi'
                ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
          >
            हिंदी
          </button>
        </div>
      </div>

      {/* Offline Banner */}
      {auth.isOffline && (
        <div
          role="status"
          className="p-2.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
        >
          <WifiOff className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{t.offlineNotice}</span>
        </div>
      )}

      {/* Pending Same-Origin OAuth Authorization Handoff */}
      {pendingOAuthTx && (
        <div
          role="status"
          className="p-3 rounded-lg border border-sky-300 dark:border-sky-800 bg-sky-50/70 dark:bg-sky-950/30 text-xs text-sky-950 dark:text-sky-200 space-y-2"
        >
          <p className="leading-relaxed">
            {locale === 'hi'
              ? auth.flowState === 'authenticated'
                ? 'आप साइन-इन हैं। बाहरी AI क्लाइंट को समीक्षा करके अनुमति देने या अस्वीकार करने के लिए आगे बढ़ें। साइन-इन से अपने-आप अनुमति नहीं मिलती।'
                : 'एक बाहरी AI क्लाइंट अनुमति की प्रतीक्षा कर रहा है। पहले Google से साइन-इन करें — इसके बाद आप अनुरोधित अनुमतियों की समीक्षा करके निर्णय लेंगे।'
              : auth.flowState === 'authenticated'
              ? 'You are signed in. Continue to review and explicitly approve or deny the external AI client request. Signing in never auto-approves access.'
              : 'An external AI client is waiting for authorization. Sign in with Google first, then review and explicitly approve or deny the requested scopes.'}
          </p>
          {auth.flowState === 'authenticated' && (
            <a
              href={`/v2/oauth/authorize?tx=${encodeURIComponent(pendingOAuthTx)}`}
              className="inline-flex items-center min-h-[44px] px-3.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold hover:opacity-90"
            >
              {locale === 'hi' ? 'अनुमति समीक्षा पर आगे बढ़ें' : 'Continue to Authorization'}
            </a>
          )}
        </div>
      )}

      {/* Status Notices */}
      {auth.notice && (
        <div
          role="status"
          aria-live="polite"
          className="p-2.5 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 text-xs text-emerald-900 dark:text-emerald-200 flex items-start gap-2"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            {auth.notice === 'success'
              ? t.authSuccessNotice
              : auth.notice === 'rotated'
              ? t.sessionRotatedNotice
              : t.loggedOutNotice}
          </span>
        </div>
      )}

      {/* Error Message */}
      {auth.errorCode && (
        <div
          role="alert"
          className="p-2.5 rounded-lg border border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/30 text-xs text-red-900 dark:text-red-200 flex items-start justify-between gap-2"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              <strong>{t.errorPrefix}:</strong> {t.errors[auth.errorCode]}
            </span>
          </div>
          <button
            type="button"
            onClick={auth.clearError}
            aria-label={t.cancelAction}
            className="text-[11px] underline shrink-0"
          >
            ×
          </button>
        </div>
      )}

      {/* State-specific content */}
      {auth.flowState === 'initializing' && (
        <div role="status" className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 py-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>{t.initializingBadge}</span>
        </div>
      )}

      {auth.flowState === 'configuration_missing' && (
        <div className="p-3 rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 space-y-1.5 text-xs">
          <div className="font-semibold flex items-center gap-1.5">
            <ShieldAlert className="w-4 h-4 text-zinc-500" />
            {t.configMissingTitle}
          </div>
          <p className="text-zinc-600 dark:text-zinc-400">{t.configMissingBody}</p>
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{t.configMissingHint}</p>
          <div className="pt-1">
            <button
              type="button"
              onClick={() => void auth.continueLocally()}
              className="min-h-[44px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
            >
              {t.continueLocally}
            </button>
          </div>
        </div>
      )}

      {auth.flowState === 'authenticating' && (
        <div role="status" aria-live="polite" className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg border border-sky-200 dark:border-sky-900 bg-sky-50/50 dark:bg-sky-950/20 text-xs">
          <span className="flex items-center gap-2 text-sky-900 dark:text-sky-200">
            <Loader2 className="w-4 h-4 animate-spin" />
            {t.signingIn}
          </span>
          <button
            type="button"
            onClick={auth.cancelSignIn}
            className="min-h-[44px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-white dark:hover:bg-zinc-800"
          >
            {t.cancelSignIn}
          </button>
        </div>
      )}

      {auth.flowState === 'authenticated' && auth.session && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs p-3 rounded-lg bg-emerald-50/40 dark:bg-emerald-950/15 border border-emerald-200/70 dark:border-emerald-900/50">
            <div>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 block">{t.accountLabel}</span>
              <strong className="break-words">{auth.session.displayName ?? auth.user.displayName}</strong>
            </div>
            <div>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 block">{t.connectionStatusLabel}</span>
              <span className="text-emerald-700 dark:text-emerald-300 font-medium">{t.connectedStatus}</span>
            </div>
            <div>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 block">{t.providerLabel}</span>
              <span className="capitalize">{auth.session.provider}</span>
              {auth.session.emailVerified && (
                <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                  {t.verifiedYes}
                </span>
              )}
            </div>
            <div>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 block">{t.sessionExpiresLabel}</span>
              <span className="font-mono-tabular text-[11px]">{formattedExpiry}</span>
            </div>
            <div className="sm:col-span-2">
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 block">{t.internalIdLabel}</span>
              <code className="font-mono-tabular text-[11px] break-all">{auth.session.userId}</code>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
              {t.sessionManagementTitle}
            </div>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
              {t.sessionPolicyNote}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={auth.isRotating || auth.isLoggingOut}
                onClick={() => void auth.rotateSession()}
                className="min-h-[44px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${auth.isRotating ? 'animate-spin' : ''}`} />
                {auth.isRotating ? t.rotatingSession : t.rotateSession}
              </button>
              <button
                type="button"
                disabled={auth.isLoggingOut || auth.isRotating}
                onClick={() => setConfirmLogoutOpen(true)}
                className="min-h-[44px] px-3.5 rounded-lg border border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-medium flex items-center gap-1.5 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50"
              >
                <LogOut className="w-3.5 h-3.5" />
                {auth.isLoggingOut ? t.signingOut : t.signOut}
              </button>
            </div>
          </div>

          {confirmLogoutOpen && (
            <div
              role="alertdialog"
              aria-labelledby="logout-confirm-heading"
              className="p-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 space-y-2 text-xs"
            >
              <div id="logout-confirm-heading" className="font-semibold text-amber-950 dark:text-amber-200">
                {t.logoutConfirmTitle}
              </div>
              <p className="text-amber-900 dark:text-amber-300 leading-relaxed">{t.logoutConfirmBody}</p>
              <div className="flex flex-wrap gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => setConfirmLogoutOpen(false)}
                  className="min-h-[44px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
                >
                  {t.cancelAction}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmLogoutOpen(false);
                    void auth.logout();
                  }}
                  className="min-h-[44px] px-3 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-medium"
                >
                  {t.logoutConfirmAction}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {auth.flowState === 'session_expired' && (
        <div className="p-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/25 space-y-2 text-xs">
          <div className="font-semibold text-amber-950 dark:text-amber-200">{t.sessionExpiredTitle}</div>
          <p className="text-amber-900 dark:text-amber-300">{t.sessionExpiredBody}</p>
        </div>
      )}

      {auth.flowState === 'service_unavailable' && (
        <div className="p-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/25 space-y-2 text-xs">
          <div className="font-semibold text-amber-950 dark:text-amber-200">{t.unavailableTitle}</div>
          <p className="text-amber-900 dark:text-amber-300">{t.unavailableBody}</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void auth.refreshSession()}
              className="min-h-[44px] px-3.5 rounded-lg border border-amber-400 dark:border-amber-700 text-xs font-medium hover:bg-amber-100/60 dark:hover:bg-amber-950/60 flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {t.retryCheck}
            </button>
            <button
              type="button"
              onClick={() => void auth.continueLocally()}
              className="min-h-[44px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
            >
              {t.continueLocally}
            </button>
          </div>
        </div>
      )}

      {/* Signed-out / Expired / Error sign-in controls */}
      {auth.configStatus.ready &&
        (auth.flowState === 'unauthenticated' ||
          auth.flowState === 'local_guest' ||
          auth.flowState === 'session_expired' ||
          auth.flowState === 'error') && (
          <div className="space-y-3">
            <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">{t.optionalExplain}</p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">{t.whatRemoteEnables}</p>

            {/* Official Google Identity Services rendered button slot */}
            <div
              ref={gisButtonRef}
              className={gisButtonReady ? 'min-h-[44px]' : 'hidden'}
              aria-label={t.signInWithGoogle}
            />

            <div className="flex flex-wrap gap-2">
              {!gisButtonReady && (
                <button
                  type="button"
                  disabled={auth.isOffline || auth.isBusy}
                  onClick={() => void auth.startGoogleSignIn()}
                  className="min-h-[44px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                >
                  {auth.flowState === 'session_expired' ? t.reauthenticateWithGoogle : t.signInWithGoogle}
                </button>
              )}
              <button
                type="button"
                onClick={() => void auth.continueLocally()}
                className="min-h-[44px] px-4 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
              >
                {t.continueLocally}
              </button>
            </div>

            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{t.googleButtonFallbackNote}</p>
          </div>
        )}

      {/* Cross-site cookie compatibility notice */}
      {auth.configStatus.crossSiteWarning && (
        <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-800 dark:text-amber-300 space-y-0.5">
          <div className="font-semibold">{t.crossSiteCookieTitle}</div>
          <p>{t.crossSiteCookieBody}</p>
        </div>
      )}

      {/* Layer independence guarantee */}
      <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 flex items-start gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
        <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
        <span>{t.separateLayersNotice}</span>
      </div>
    </section>
  );
};
