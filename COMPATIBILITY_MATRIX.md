# AI Novel Studio — Browser & Operating-System Compatibility Matrix

AI Novel Studio is a universal, local-first web application built with standard Web APIs (React, TypeScript, Tailwind CSS, IndexedDB, Fetch/Streams, Web Crypto, Blob/URL, and Service Workers). It requires **zero native OS wrappers**, **zero Android-only or iOS-only packages**, and **zero server-side accounts or forced cloud sync**.

> **Honesty Rule**: A passing TypeScript compile, Vite production build, or mocked Vitest suite verifies **code correctness and progressive fallback logic**—it does **not** constitute physical browser/hardware verification. Every cell below separates **Code / Automated Status** from **Physical Browser Verification Status**.

---

## 1. Operating System Coverage

| Operating System | Form Factor / Responsive Mode | Primary Input Support | PWA Install Path | Automated / Code Status | Physical Device Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Windows** | Desktop 3-panel (`lg+`), resizable/collapsible inspector | Keyboard (`Ctrl+S`, `Ctrl+Z`, `Ctrl+Shift+Z`, `Escape`), mouse, trackpad, touch | Chromium `beforeinstallprompt` (Chrome / Edge) | Code-verified | **Not run in physical browser** |
| **macOS** | Desktop 3-panel (`lg+`), collapsible/expandable inspector | Keyboard (`Cmd+S`, `Cmd+Z`, `Cmd+Shift+Z`, `Escape`), trackpad, mouse, IME (`!isComposing`) | Chrome / Edge prompt; Safari Dock/web-app (optional) | Code-verified | **Not run in physical browser** |
| **Linux** | Desktop 3-panel (`lg+`), collapsible/expandable inspector | Keyboard (`Ctrl+S`, `Ctrl+Z`, `Escape`), mouse, trackpad, IME | Chromium `beforeinstallprompt`; Firefox runs full web app | Code-verified | **Not run in physical browser** |
| **ChromeOS** | Desktop 3-panel (`lg+`) or Tablet 2-panel (`md`) | Keyboard (`Ctrl+*`), trackpad, touch, stylus | Chrome `beforeinstallprompt` | Code-verified | **Not run in physical browser** |
| **Android** | Mobile single-panel (`<md`) + drawers; `100dvh` keyboard fit | Touch (`>=44px` targets, `touch-action: manipulation`), soft keyboard | Chrome / Edge `beforeinstallprompt` | Code-verified | **Not run in physical browser** |
| **iPhone (iOS)** | Mobile single-panel (`<md`) + drawers; `100dvh` + `16px` Safari input guard | Touch (`>=44px`), soft keyboard, Safari toolbar safe-area (`pb-safe`) | Safari **Share -> Add to Home Screen** modal guide | Code-verified | **Not run in physical device** |
| **iPad (iPadOS)** | Tablet 2-panel (`md..lg`) or Mobile (`<md`) + drawer inspector | Touch, Apple Pencil/stylus, hardware keyboard (`Cmd+*`), iPadOS 13+ UA + touch detection | Safari **Share -> Add to Home Screen** (`MacIntel` + `maxTouchPoints > 1`) | Code-verified | **Not run in physical device** |

---

## 2. Browser Engine Matrix

| Capability Dimension | Google Chrome | Microsoft Edge | Mozilla Firefox | Apple Safari (macOS / iOS / iPadOS) | Implementation Safeguards |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Responsive 3 / 2 / 1-Panel Layout** | CSS Grid + Flexbox + `100dvh` | CSS Grid + Flexbox + `100dvh` | Flexbox `min-h-0` scroll containers + `100dvh` | Progressive `h-screen supports-[height:100dvh]:h-[100dvh]` + `16px` WebKit input guard | `src/App.tsx`, `src/index.css`, `src/components/AIChatWorkspace.tsx` |
| **Keyboard, Shortcuts & Dialogs** | `Escape`, `Ctrl/Cmd+S/Z`, `:focus-visible`, `role="dialog"` | Same as Chrome | Same; strict `:focus-visible` outlines | Same; `Cmd+S/Z` + `!e.nativeEvent.isComposing` IME guard | `src/App.tsx`, `ChaptersTab.tsx`, `AIChatWorkspace.tsx`, `index.css` |
| **IndexedDB v3 & Quota Handling** | Supported (`ai_novel_studio_db`, v3) | Supported | Supported (note Private Browsing restrictions) | Supported (note 7-day ITP eviction if not installed to Home Screen) | Atomic TX imports, `QuotaExceededError` handling (`src/db/storage.ts`), `navigator.storage.persisted/persist` detection |
| **User-Controlled Exports** | JSON, DOCX (zero-dep ZIP), MD, HTML, TXT, CSV, Print iframe | Same as Chrome | Same as Chrome | Same; hidden `iframe.srcdoc` print with HTML fallback (`URL.createObjectURL`) | `src/components/ExportModal.tsx`, `src/utils/docxExport.ts` |
| **PWA Install & Offline SW** | `beforeinstallprompt` + selective precache SW | `beforeinstallprompt` + selective precache SW | **No install prompt** -> install button stays hidden; offline SW & web app work 100% | iOS/iPadOS Safari shows non-blocking A2HS guide; macOS Safari hides prompt cleanly | `src/hooks/usePWA.ts` (`isAppleMobileDevice`), `public/sw.js`, `vite.config.ts` |
| **Client-Only BYOK AI Calls** | Fetch + SSE streams + `AbortController`; user-owned CORS note on OpenAI/DeepSeek | Same as Chrome | Same as Chrome | Safari stream cancellation & `AbortSignal` supported in modern WebKit | `src/services/ai/providerRegistry.ts` (`x-goog-api-key` Gemini header, `scrubApiKey`) |

---

## 3. Known Browser Platform Constraints (Communicated Honestly)

1. **Safari 7-Day Script-Writable Storage Cap (iOS / iPadOS / macOS)**:
   - Uninstalled websites in Safari that are not opened for 7 days may have browser-managed IndexedDB evicted by WebKit ITP. Users on Safari are encouraged to either **Add to Home Screen** or regularly export **Complete Studio Backup (.json)** / **Single Project Archive (.json)** files.
2. **Firefox & Desktop Safari PWA Install UI**:
   - Firefox Desktop and older Desktop Safari do not fire Chromium's `beforeinstallprompt` event. The install button cleanly omits itself on those browsers while keeping 100% of writing, storage, export, and offline features available.
3. **Browser CORS Policies on Direct BYOK Requests**:
   - Chrome, Edge, Firefox, and Safari enforce browser CORS policies when calling external AI endpoints directly without a server proxy. Providers that disable browser CORS headers (e.g., direct OpenAI or DeepSeek endpoints) require a user-hosted CORS-enabled gateway or local Ollama (`localhost`) + CORS configuration, which is clearly disclosed in `AIConnectionsModal`.
4. **Private / Incognito Browsing Windows**:
   - IndexedDB quota is severely capped or ephemeral across Chrome Incognito, Firefox Private Windows, and Safari Private Browsing. `StorageService` formats `QuotaExceededError` and security restrictions into actionable warnings without crashing.

---

## 4. Verification Ledger

| Check Type | Scope | Status | Notes |
| :--- | :--- | :--- | :--- |
| TypeScript (`npm run lint`) | Static types across all React/TS/PWA modules | **Executed & Passed (0 errors)** | `tsc --noEmit` |
| Production Build (`npm run build`) | Bundle splitting + SW precache injection | **Executed & Passed (866ms)** | `index` 108.93 kB (32.09 kB gzip); SW precache `47` files = 271,089 B gzip (`ai-novel-studio-v3-8119e8c7`) |
| Vitest Suite (`npm test`) | IndexedDB v3 (`fake-indexeddb`), atomic TX rollback, URL XSS sanitization, imports/exports, focus-trap logic, security scrubbing, source checks | **Executed & Passed (44/44)** | Runs in Node with `fake-indexeddb` & mocked AI APIs |
| Headless Chromium CDP Audit (Linux x86_64) | 14 viewports (`360×800` through `1920×1080`), SW offline cache + offline editing + 6 export formats, `106,676`-char Hindi+English persistence, XSS guard, IME guard, modal focus restore, mocked SSE stream/stop | **Executed & Passed (0 errors)** | Verified in `chrome-headless-shell` (`vite preview` on `dist/`) |
| Remaining Live Browser Matrix (Windows Chrome/Edge/Firefox, macOS Safari/Chrome/Firefox, Linux Firefox, Android Chrome/Firefox, iPhone Safari, iPad Safari) | Visual rendering, soft-keyboard resize, native print dialogs, live Safari 7-day ITP, desktop/mobile Firefox | **Pending physical verification (NOT TESTED)** | No non-Chromium or physical OS runtimes in container; verify on hardware before `PRODUCTION CANDIDATE` |

