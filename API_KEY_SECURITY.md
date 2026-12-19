# BYOK API Key & Provider Security — Novel Agent

**Implementations**: [`src/services/aiService.ts`](./src/services/aiService.ts), [`src/services/ai/providerRegistry.ts`](./src/services/ai/providerRegistry.ts), [`src/utils/betaDiagnostics.ts`](./src/utils/betaDiagnostics.ts), [`.env.example`](./.env.example), [`metadata.json`](./metadata.json)

## 1. Strict Session-RAM-Only Architecture

- **No Shared Owner Key**: Novel Agent has no owner-funded Gemini/OpenAI API key, no `GEMINI_API_KEY` server environment variable, and no backend AI proxy (`metadata.json` omits `MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API`, `package.json` contains no Express AI proxy).
- **RAM-Only Key Map**: All user provider keys live solely in an in-memory JavaScript `Map` (`sessionApiKeys`). They are never written to `localStorage`, `sessionStorage`, `IndexedDB` (`ai_novel_studio_db`), `.json` project exports, or diagnostic reports.
- **Automatic Clear on Reload**: Reloading or closing the tab immediately wipes every provider API key from browser memory.

## 2. Preserved 9 BYOK Providers

All 9 providers in `PROVIDER_CATALOG` remain active and share the Central AI Execution Gate:
1. **Google Gemini** (`gemini`) — Direct `@google/genai` SDK + `x-goog-api-key` HTTP header for REST model discovery (`providerRegistry.ts:532`, never `?key=` URL query strings)
2. **OpenAI** (`openai`) — Bearer header auth
3. **Anthropic Claude** (`anthropic`) — `x-api-key` + `anthropic-dangerous-direct-browser-access: true`
4. **OpenRouter** (`openrouter`) — Bearer auth + `X-Title: Novel Agent`
5. **Groq** (`groq`) — Bearer auth
6. **Mistral** (`mistral`) — Bearer auth
7. **DeepSeek** (`deepseek`) — Bearer auth
8. **Custom OpenAI-Compatible** (`openai-compatible`) — User endpoint URL + optional Bearer token
9. **Ollama** (`ollama`) — Local `http://localhost:11434` (allowed in CSP `connect-src`)

## 3. Secret Redaction & Diagnostic Safety

- `scrubApiKey()` (`providerRegistry.ts:355`) redacts `x-goog-api-key`, `Authorization: Bearer ...`, `sk-...`, `AIza...`, and related token patterns from surfaced error messages.
- `collectBetaDiagnosticReport()` (`betaDiagnostics.ts`) records provider names and connection flags (`hasKey: boolean`) without exporting raw credentials.
- `public/_headers` omits any dynamic script evaluation directive (`'unsafe-eval'` absent) and pins `script-src 'self'`, reducing third-party script exfiltration surface for in-memory keys.
