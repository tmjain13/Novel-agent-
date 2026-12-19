# AI Novel Studio

A universal, multi-project, mobile-first, local-first **Bring Your Own Key (BYOK)** creative writing workspace and installable Progressive Web App (PWA).

## Key Principles

- **Universal & Multi-Project**: Write novels, short stories, screenplays, manga scripts, non-fiction, or worldbuilding compendiums. Start from a clean **Blank Project** or 11 optional original starter packs.
- **Strict Project Isolation**: Every project maintains isolated chapters, Story Guide, characters, worldbuilding lore, timeline events, research notes, reference files, Story Intelligence records, and AI chat conversations.
- **Local-First IndexedDB Storage**: All project records live locally inside your browser’s IndexedDB (`ai_novel_studio_db`, v3) with transactional JSON export/import and safe migration from older schemas.
- **Session-RAM-Only BYOK Security**: There is **no shared application-owner API key**, **no server-side `GEMINI_API_KEY`**, and **no backend AI proxy**. User-supplied API keys stay exclusively in session memory (`sessionApiKeys`), are sent directly from the browser (including `x-goog-api-key` header auth for Gemini model discovery rather than URL query strings), are never written to `localStorage`, `sessionStorage`, `IndexedDB`, exports, or logs, and are automatically cleared on refresh or restart.
- **Manual Mode & Offline Support**: Full manuscript writing, Story Guide, Character Studio, Worldbuilding, Timeline, Research, Canon Locks, exports, and structured prompt generation work offline or without an API key.
- **Safe AI Integration**: AI suggestions never overwrite manuscript prose without explicit user review and approval (and automatically save a revision snapshot first).

## Supported BYOK Connectors

Configure any supported provider in **AI Connections**:
- Google Gemini (`@google/genai`, streaming + `AbortController` cancellation + header-based model discovery)
- OpenAI (`chat/completions` + model discovery)
- Anthropic Claude (direct browser access opt-in header + SSE streaming)
- OpenRouter
- Groq
- Mistral AI
- DeepSeek
- Custom OpenAI-Compatible Endpoints
- Ollama (Local)

> **Security Note**: Browser-based BYOK calls go directly from your device to your chosen AI provider. Do not enter personal API keys on untrusted shared devices or browsers with untrusted extensions.

## Development & Verification

```bash
bun install      # or npm install
npm run dev      # Start Vite dev server on port 3000
npm test         # Run Vitest unit & IndexedDB isolation suite
npm run lint     # TypeScript type-check (tsc --noEmit)
npm run build    # Production build + injects build-hashed SW cache version & selective precache list
```

## Installing as a PWA & Cache Strategy

- **Selective Precache + Runtime Caching**: Core app shell and offline writing/export chunks are precached during Service Worker installation under a build-hashed cache version (`ai-novel-studio-v3-<hash>`). Deferred online-only AI chunks (`gemini-sdk-*`, `AIConnectionsModal-*`, `ModelComparisonTab-*`) are excluded from initial install downloads and runtime-cached on first online use. Stale caches from previous builds are removed on `activate`, while failed updates leave the working offline cache intact.
- **Android (Chrome / Edge)**: Tap the in-app **Install App (PWA)** button or browser **Install app / Add to Home screen**.
- **iOS / iPadOS (Safari)**: Tap **Share** -> **Add to Home Screen** (including modern iPadOS).
- **Desktop (Chrome / Edge / Firefox / Safari)**: Use the address bar install icon or the sidebar **Install App (PWA)** button where supported; browsers without install prompts keep full web and offline capabilities without extra clutter.

## Cross-Platform Browser & OS Compatibility

See [`COMPATIBILITY_MATRIX.md`](./COMPATIBILITY_MATRIX.md) and [`COMPATIBILITY_AUDIT.md`](./COMPATIBILITY_AUDIT.md) for the compatibility matrix and full compatibility/accessibility audit across Windows, macOS, Linux, ChromeOS, Android, iPhone, and iPad—including honest separation between automated/headless Chromium CDP checks and unverified physical browsers.

