export type AuthLocale = 'en' | 'hi';

const LOCALE_STORAGE_KEY = 'novel_agent_auth_locale_v1';

export interface AuthMessages {
  languageLabel: string;
  title: string;
  subtitle: string;
  optionalBadge: string;
  localGuestActive: string;
  signedInBadge: string;
  authenticatingBadge: string;
  sessionExpiredBadge: string;
  unavailableBadge: string;
  configMissingBadge: string;
  initializingBadge: string;
  optionalExplain: string;
  whatRemoteEnables: string;
  separateLayersNotice: string;
  signInWithGoogle: string;
  reauthenticateWithGoogle: string;
  continueLocally: string;
  signingIn: string;
  cancelSignIn: string;
  retryCheck: string;
  rotateSession: string;
  rotatingSession: string;
  signOut: string;
  signingOut: string;
  logoutConfirmTitle: string;
  logoutConfirmBody: string;
  logoutConfirmAction: string;
  cancelAction: string;
  sessionManagementTitle: string;
  sessionPolicyNote: string;
  accountLabel: string;
  providerLabel: string;
  internalIdLabel: string;
  emailVerifiedLabel: string;
  verifiedYes: string;
  sessionExpiresLabel: string;
  connectionStatusLabel: string;
  connectedStatus: string;
  authSuccessNotice: string;
  sessionRotatedNotice: string;
  loggedOutNotice: string;
  sessionExpiredTitle: string;
  sessionExpiredBody: string;
  unavailableTitle: string;
  unavailableBody: string;
  configMissingTitle: string;
  configMissingBody: string;
  configMissingHint: string;
  crossSiteCookieTitle: string;
  crossSiteCookieBody: string;
  offlineNotice: string;
  googleButtonFallbackNote: string;
  errorPrefix: string;
  errors: {
    configuration_missing: string;
    invalid_api_origin: string;
    offline: string;
    network_error: string;
    timeout: string;
    cancelled: string;
    script_unavailable: string;
    invalid_nonce: string;
    id_token_replay: string;
    authentication_required: string;
    account_revoked: string;
    forbidden: string;
    rate_limited: string;
    service_unavailable: string;
    invalid_response: string;
    origin_not_allowed: string;
    already_in_progress: string;
    unknown: string;
  };
}

export const AUTH_MESSAGES: Record<AuthLocale, AuthMessages> = {
  en: {
    languageLabel: 'Language',
    title: 'Google Account Sign-In',
    subtitle: 'Optional identity layer for remote MCP hosts and future connected services.',
    optionalBadge: 'Optional',
    localGuestActive: 'Local Guest Mode Active',
    signedInBadge: 'Authenticated',
    authenticatingBadge: 'Signing In…',
    sessionExpiredBadge: 'Session Expired',
    unavailableBadge: 'Unavailable',
    configMissingBadge: 'Not Configured',
    initializingBadge: 'Checking Session…',
    optionalExplain:
      'Google Sign-In is completely optional. You can write novels, edit chapters, manage characters and world lore, and use local IndexedDB or BYOK providers without signing in.',
    whatRemoteEnables:
      'Signing in establishes a verified HttpOnly browser session needed only when authorizing remote AI hosts (such as ChatGPT or Claude via MCP OAuth 2.1).',
    separateLayersNotice:
      'Google Sign-In NEVER automatically authorizes ChatGPT, Claude, Gemini, GitHub, Cloudflare, or Google Drive BYOS. Each layer requires separate explicit approval.',
    signInWithGoogle: 'Sign in with Google',
    reauthenticateWithGoogle: 'Sign in again with Google',
    continueLocally: 'Continue locally',
    signingIn: 'Authentication in progress…',
    cancelSignIn: 'Cancel',
    retryCheck: 'Retry status check',
    rotateSession: 'Rotate session',
    rotatingSession: 'Rotating…',
    signOut: 'Sign out',
    signingOut: 'Signing out…',
    logoutConfirmTitle: 'Confirm sign out',
    logoutConfirmBody:
      'This ends your remote browser session only. Your local novels, chapters, settings, BYOK session keys, and separate service permissions will NOT be deleted.',
    logoutConfirmAction: 'Yes, sign out',
    cancelAction: 'Cancel',
    sessionManagementTitle: 'Session management',
    sessionPolicyNote:
      'Sessions use an HttpOnly, Secure, SameSite=Lax cookie managed solely by the backend. Tokens are never readable by JavaScript or saved in browser storage. Rotation runs only on fresh sign-in or when you click Rotate session.',
    accountLabel: 'Verified account',
    providerLabel: 'Provider',
    internalIdLabel: 'Internal ID',
    emailVerifiedLabel: 'Email status',
    verifiedYes: 'Verified',
    sessionExpiresLabel: 'Session expires',
    connectionStatusLabel: 'Status',
    connectedStatus: 'Active server-verified session',
    authSuccessNotice: 'Authentication successful. Your browser session is active.',
    sessionRotatedNotice: 'Session rotated successfully. The previous session token was revoked.',
    loggedOutNotice: 'Signed out. Your local workspace and manuscripts remain intact.',
    sessionExpiredTitle: 'Your session expired',
    sessionExpiredBody:
      'Please sign in again if you need remote AI host authorization. All local work remains safely preserved on this device.',
    unavailableTitle: 'Remote authentication unavailable',
    unavailableBody:
      'The authentication backend could not be reached right now. All local-first writing and IndexedDB features continue working normally.',
    configMissingTitle: 'Google authentication is not configured',
    configMissingBody:
      'This environment does not have Google Sign-In or an authentication Worker URL configured yet, so sign-in is disabled rather than simulated.',
    configMissingHint:
      'Configure VITE_GOOGLE_CLIENT_ID and VITE_AUTH_API_ORIGIN (HTTPS) when deploying with the staging Worker. Manual Mode remains fully available.',
    crossSiteCookieTitle: 'Cross-site cookie notice',
    crossSiteCookieBody:
      'Your frontend origin and authentication Worker appear to be on different sites. Modern browsers may block SameSite=Lax cookies across sites. For reliable production sessions, route the Worker on a same-site custom domain or proxy path.',
    offlineNotice: 'You are currently offline. Local writing works normally; remote sign-in requires internet access.',
    googleButtonFallbackNote:
      'Basic identity scopes only (openid, profile, email). No Google Drive, Gmail, Calendar, or Contacts access is requested.',
    errorPrefix: 'Authentication error',
    errors: {
      configuration_missing: 'Google Sign-In is not configured in this environment.',
      invalid_api_origin: 'Configured authentication backend URL must use HTTPS (or loopback for local development).',
      offline: 'No internet connection. Continue working locally and retry when back online.',
      network_error: 'Unable to reach the authentication server. Please try again later.',
      timeout: 'Authentication request timed out. Please try again.',
      cancelled: 'Sign-in was cancelled. You can continue in Local Guest Mode.',
      script_unavailable: 'Google Sign-In script could not be loaded (network or Content Security Policy restriction).',
      invalid_nonce: 'The sign-in security nonce expired or was already used. Please try again.',
      id_token_replay: 'This Google sign-in token was already used. Please start a fresh sign-in.',
      authentication_required: 'No active remote session found. Please sign in to continue.',
      account_revoked: 'This account session is no longer active or has been revoked.',
      forbidden: 'Access was denied by the authentication server.',
      rate_limited: 'Too many authentication attempts. Please wait a moment and try again.',
      service_unavailable: 'Authentication service is temporarily unavailable. Local features still work.',
      invalid_response: 'Received an unexpected response from the authentication server.',
      origin_not_allowed: 'This website origin is not allowed by the authentication server configuration.',
      already_in_progress: 'A sign-in request is already in progress.',
      unknown: 'Authentication could not be completed. Please try again.',
    },
  },
  hi: {
    languageLabel: 'भाषा',
    title: 'Google खाता साइन-इन',
    subtitle: 'रिमोट MCP होस्ट और भविष्य की जुड़ी सेवाओं के लिए वैकल्पिक पहचान परत।',
    optionalBadge: 'वैकल्पिक',
    localGuestActive: 'लोकल गेस्ट मोड सक्रिय है',
    signedInBadge: 'प्रमाणित',
    authenticatingBadge: 'साइन-इन हो रहा है…',
    sessionExpiredBadge: 'सत्र समाप्त',
    unavailableBadge: 'अनुपलब्ध',
    configMissingBadge: 'कॉन्फ़िगर नहीं है',
    initializingBadge: 'सत्र जाँचा जा रहा है…',
    optionalExplain:
      'Google साइन-इन पूरी तरह वैकल्पिक है। आप बिना साइन-इन किए उपन्यास लिख सकते हैं, अध्याय संपादित कर सकते हैं, पात्र और वर्ल्ड लोर प्रबंधित कर सकते हैं, और लोकल IndexedDB या BYOK प्रोवाइडर का उपयोग कर सकते हैं।',
    whatRemoteEnables:
      'साइन-इन एक सत्यापित HttpOnly ब्राउज़र सत्र बनाता है, जिसकी आवश्यकता केवल रिमोट AI होस्ट (जैसे MCP OAuth 2.1 के माध्यम से ChatGPT या Claude) को अधिकृत करते समय होती है।',
    separateLayersNotice:
      'Google साइन-इन अपने आप ChatGPT, Claude, Gemini, GitHub, Cloudflare या Google Drive BYOS को अनुमति नहीं देता। प्रत्येक परत के लिए अलग स्पष्ट स्वीकृति आवश्यक है।',
    signInWithGoogle: 'Google से साइन इन करें',
    reauthenticateWithGoogle: 'Google से फिर से साइन इन करें',
    continueLocally: 'लोकल मोड में जारी रखें',
    signingIn: 'प्रमाणीकरण प्रगति पर है…',
    cancelSignIn: 'रद्द करें',
    retryCheck: 'स्थिति पुनः जाँचें',
    rotateSession: 'सत्र रोटेट करें',
    rotatingSession: 'रोटेट हो रहा है…',
    signOut: 'साइन आउट करें',
    signingOut: 'साइन आउट हो रहा है…',
    logoutConfirmTitle: 'साइन आउट की पुष्टि करें',
    logoutConfirmBody:
      'यह केवल आपके रिमोट ब्राउज़र सत्र को समाप्त करेगा। आपके लोकल उपन्यास, अध्याय, सेटिंग्स, BYOK सत्र कुंजियाँ और अलग सेवा अनुमतियाँ हटाई नहीं जाएँगी।',
    logoutConfirmAction: 'हाँ, साइन आउट करें',
    cancelAction: 'रद्द करें',
    sessionManagementTitle: 'सत्र प्रबंधन',
    sessionPolicyNote:
      'सत्र केवल बैकएंड द्वारा प्रबंधित HttpOnly, Secure, SameSite=Lax कुकी का उपयोग करते हैं। टोकन JavaScript द्वारा पढ़े नहीं जा सकते और ब्राउज़र स्टोरेज में सहेजे नहीं जाते। रोटेशन केवल नए साइन-इन पर या आपके "सत्र रोटेट करें" क्लिक करने पर होता है।',
    accountLabel: 'सत्यापित खाता',
    providerLabel: 'प्रोवाइडर',
    internalIdLabel: 'आंतरिक ID',
    emailVerifiedLabel: 'ईमेल स्थिति',
    verifiedYes: 'सत्यापित',
    sessionExpiresLabel: 'सत्र समाप्ति',
    connectionStatusLabel: 'स्थिति',
    connectedStatus: 'सक्रिय सर्वर-सत्यापित सत्र',
    authSuccessNotice: 'प्रमाणीकरण सफल रहा। आपका ब्राउज़र सत्र सक्रिय है।',
    sessionRotatedNotice: 'सत्र सफलतापूर्वक रोटेट हुआ। पिछला सत्र टोकन रद्द कर दिया गया है।',
    loggedOutNotice: 'साइन आउट हो गया। आपका लोकल कार्यस्थान और पांडुलिपियाँ सुरक्षित हैं।',
    sessionExpiredTitle: 'आपका सत्र समाप्त हो गया है',
    sessionExpiredBody:
      'यदि आपको रिमोट AI होस्ट अनुमति चाहिए तो कृपया पुनः साइन इन करें। आपका सभी लोकल काम इस डिवाइस पर सुरक्षित है।',
    unavailableTitle: 'रिमोट प्रमाणीकरण उपलब्ध नहीं है',
    unavailableBody:
      'अभी प्रमाणीकरण सर्वर से संपर्क नहीं हो पा रहा है। सभी लोकल-फ़र्स्ट लेखन और IndexedDB सुविधाएँ सामान्य रूप से काम कर रही हैं।',
    configMissingTitle: 'Google प्रमाणीकरण कॉन्फ़िगर नहीं है',
    configMissingBody:
      'इस वातावरण में अभी Google साइन-इन या प्रमाणीकरण Worker URL सेट नहीं है, इसलिए नकली लॉगिन दिखाने के बजाय इसे सुरक्षित रूप से बंद रखा गया है।',
    configMissingHint:
      'स्टेजिंग Worker के साथ डिप्लॉय करते समय VITE_GOOGLE_CLIENT_ID और VITE_AUTH_API_ORIGIN (HTTPS) कॉन्फ़िगर करें। मैनुअल मोड पूरी तरह उपलब्ध है।',
    crossSiteCookieTitle: 'क्रॉस-साइट कुकी सूचना',
    crossSiteCookieBody:
      'आपका फ्रंटएंड और प्रमाणीकरण Worker अलग-अलग साइट पर दिखाई देते हैं। आधुनिक ब्राउज़र अलग साइट के बीच SameSite=Lax कुकी को ब्लॉक कर सकते हैं। विश्वसनीय सत्रों के लिए एक ही साइट का कस्टम डोमेन या प्रॉक्सी पथ उपयोग करें।',
    offlineNotice: 'आप अभी ऑफ़लाइन हैं। लोकल लेखन सामान्य रूप से चलता रहेगा; रिमोट साइन-इन के लिए इंटरनेट आवश्यक है।',
    googleButtonFallbackNote:
      'केवल बुनियादी पहचान अनुमतियाँ (openid, profile, email)। Google Drive, Gmail, Calendar या Contacts की अनुमति नहीं माँगी जाती।',
    errorPrefix: 'प्रमाणीकरण त्रुटि',
    errors: {
      configuration_missing: 'इस वातावरण में Google साइन-इन कॉन्फ़िगर नहीं है।',
      invalid_api_origin: 'कॉन्फ़िगर किया गया प्रमाणीकरण सर्वर URL HTTPS होना चाहिए (लोकल डेव में loopback अनुमत है)।',
      offline: 'इंटरनेट कनेक्शन नहीं है। लोकल मोड में काम जारी रखें और ऑनलाइन होने पर पुनः प्रयास करें।',
      network_error: 'प्रमाणीकरण सर्वर से संपर्क नहीं हो सका। कृपया बाद में पुनः प्रयास करें।',
      timeout: 'प्रमाणीकरण अनुरोध का समय समाप्त हो गया। कृपया पुनः प्रयास करें।',
      cancelled: 'साइन-इन रद्द कर दिया गया। आप लोकल गेस्ट मोड में जारी रख सकते हैं।',
      script_unavailable: 'Google साइन-इन स्क्रिप्ट लोड नहीं हो सकी (नेटवर्क या CSP प्रतिबंध)।',
      invalid_nonce: 'सुरक्षा नॉन्स समाप्त हो गया या पहले ही उपयोग किया जा चुका है। कृपया पुनः प्रयास करें।',
      id_token_replay: 'यह Google साइन-इन टोकन पहले ही उपयोग किया जा चुका है। कृपया नया साइन-इन शुरू करें।',
      authentication_required: 'कोई सक्रिय रिमोट सत्र नहीं मिला। जारी रखने के लिए कृपया साइन इन करें।',
      account_revoked: 'यह खाता सत्र अब सक्रिय नहीं है या रद्द कर दिया गया है।',
      forbidden: 'प्रमाणीकरण सर्वर द्वारा अनुमति अस्वीकार कर दी गई।',
      rate_limited: 'बहुत अधिक साइन-इन प्रयास। कृपया कुछ क्षण प्रतीक्षा करके पुनः प्रयास करें।',
      service_unavailable: 'प्रमाणीकरण सेवा अस्थायी रूप से अनुपलब्ध है। लोकल सुविधाएँ काम करती रहेंगी।',
      invalid_response: 'प्रमाणीकरण सर्वर से अप्रत्याशित उत्तर प्राप्त हुआ।',
      origin_not_allowed: 'यह वेबसाइट ओरिजिन सर्वर कॉन्फ़िगरेशन द्वारा अनुमत नहीं है।',
      already_in_progress: 'एक साइन-इन अनुरोध पहले से प्रगति पर है।',
      unknown: 'प्रमाणीकरण पूरा नहीं हो सका। कृपया पुनः प्रयास करें।',
    },
  },
};

export function getSavedAuthLocale(): AuthLocale {
  try {
    const val = globalThis.localStorage?.getItem(LOCALE_STORAGE_KEY);
    return val === 'hi' ? 'hi' : 'en';
  } catch {
    return 'en';
  }
}

export function saveAuthLocale(locale: AuthLocale): void {
  try {
    globalThis.localStorage?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage unavailability
  }
}
