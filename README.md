# Novel Agent

A universal, multi-project, mobile-first, local-first **Bring Your Own Key (BYOK)** creative writing workspace, Model Context Protocol (MCP) connector platform, and installable Progressive Web App (PWA) (formerly *AI Novel Studio*).

## Key Principles

- **Universal & Multi-Project**: Write novels, short stories, screenplays, manga scripts, non-fiction, or worldbuilding compendiums. Start from a clean **Blank Project** or 11 optional original starter packs.
- **Strict Project Isolation**: Every project maintains isolated chapters, Story Guide (`StoryBible`), characters, worldbuilding lore, timeline events, research notes, reference files, Story Intelligence records (`CanonFact`, `PlotThread`, `StyleProfile`), and AI chat conversations.
- **Local-First IndexedDB Storage**: All project records live locally inside your browser’s IndexedDB (`ai_novel_studio_db`, v3 — preserved verbatim for zero-downtime upgrade compatibility) with transactional JSON export/import and safe schema migration.
- **Session-RAM-Only BYOK Security**: There is **no shared application-owner API key**, **no server-side `GEMINI_API_KEY`**, and **no backend AI proxy**. User-supplied API keys stay exclusively in session memory (`sessionApiKeys`), are sent directly from the browser (including `x-goog-api-key` header auth for Gemini model discovery rather than URL query strings), are never written to `localStorage`, `sessionStorage`, `IndexedDB`, exports, or logs, and are automatically cleared on refresh or reload.
- **Google Drive BYOS Sync**: Optional user-owned storage (`Novel Agent (BYOS)` folder + legacy `AI Novel Studio (BYOS)` fallback) using `drive.file` scope, ephemeral RAM-only OAuth tokens, POST-body token revocation, conflict detection (`BYOS_CONFLICT`), and 12-slice project bundle parity.
- **Hardened Remote & Local MCP**: Cloudflare Worker OAuth 2.1 (S256 PKCE) + Streamable HTTP MCP endpoint (`worker/mcpWorker.ts`) with fail-closed `MCP_KV`, Firebase ID token verification, refresh-token reuse detection, ephemeral per-request `X-BYOS-Drive-Token`, disabled-by-default remote writes, and SHA-256 request/content-hash bound approvals.
- **Manual Mode & Offline Support**: Full manuscript writing, Story Guide, Character Studio, Worldbuilding, Timeline, Research, Canon Locks, deterministic continuity scanning, exports (`.docx`, `.html`, `.md`, `.csv`, `.json`), and structured prompt generation work offline or without an API key.
- **Safe AI Integration**: AI suggestions never overwrite manuscript prose without explicit user review and approval (saving a `ChapterRevision` snapshot before changes).

## Supported BYOK Connectors

Configure any supported provider in **AI Connections**:
- Google Gemini (`@google/genai`, streaming + `AbortController` cancellation + `x-goog-api-key` header model discovery)
- OpenAI (`chat/completions` + model discovery)
- Anthropic Claude (`anthropic-dangerous-direct-browser-access` header opt-in + SSE streaming)
- OpenRouter (`X-Title: Novel Agent`)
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
npm test         # Run Vitest unit, security remediation & IndexedDB isolation suite
npm run lint     # TypeScript type-check (tsc --noEmit)
npm run build    # Production build + injects build-hashed SW cache version & selective precache list
```

## Installing as a PWA & Cache Strategy

- **Selective Precache + Runtime Caching**: Core app shell and offline writing/export chunks are precached during Service Worker installation under a build-hashed cache version (`novel-agent-v4-<hash>`). Deferred online-only AI chunks (`gemini-sdk-*`, `AIConnectionsModal-*`, `ModelComparisonTab-*`) are excluded from initial install downloads and runtime-cached on first online use. Stale `novel-agent-*` and legacy `ai-novel-studio-*` caches are removed on `activate`, while failed updates leave the working offline cache intact.
- **Android (Chrome / Edge)**: Tap **Install App (PWA)** or browser **Install app / Add to Home screen**.
- **iOS / iPadOS (Safari)**: Tap **Share** -> **Add to Home Screen** (including modern iPadOS).
- **Desktop (Chrome / Edge / Firefox / Safari)**: Use the address bar install icon or the sidebar **Install App (PWA)** button where supported.

## Security, Architecture & Operations Documentation

- [`SECURITY_AUDIT_REPORT.md`](./SECURITY_AUDIT_REPORT.md) — Verified vulnerability inventory & PoC test outcomes
- [`SECURITY_REMEDIATION_REPORT.md`](./SECURITY_REMEDIATION_REPORT.md) — Detailed remediation architecture & changed-file verification
- [`OAUTH_SECURITY.md`](./OAUTH_SECURITY.md) — Cloudflare Worker OAuth 2.1, PKCE, Firebase verification & token-family security
- [`MCP_SECURITY.md`](./MCP_SECURITY.md) — Remote MCP Worker, Local Bridge (`window.novelAgentConnector`), MCP Client & A2A security
- [`BYOS_GOOGLE_DRIVE.md`](./BYOS_GOOGLE_DRIVE.md) — Google Drive BYOS 12-slice sync, conflict detection & OAuth token lifecycle
- [`API_KEY_SECURITY.md`](./API_KEY_SECURITY.md) — Session-RAM-only BYOK architecture across all 9 providers
- [`NOVEL_AGENT_BRANDING.md`](./NOVEL_AGENT_BRANDING.md) — Rebranding inventory & backward-compatibility aliases
- [`DEPLOYMENT_CHECKLIST.md`](./DEPLOYMENT_CHECKLIST.md) — Cloudflare Pages & Cloudflare Workers production checklist
- [`KNOWN_LIMITATIONS.md`](./KNOWN_LIMITATIONS.md) — Architectural constraints, testing boundaries & residual risks
- [`COMPATIBILITY_MATRIX.md`](./COMPATIBILITY_MATRIX.md) & [`COMPATIBILITY_AUDIT.md`](./COMPATIBILITY_AUDIT.md) — Cross-platform & accessibility notes
