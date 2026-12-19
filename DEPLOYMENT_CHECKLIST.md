# Deployment Checklist — Novel Agent (Pages + Cloudflare Worker)

This checklist covers deploying both the static Vite PWA (`dist/` -> Cloudflare Pages) and the hardened Remote MCP + OAuth Worker (`worker/mcpWorker.ts` -> Cloudflare Workers).

## 1. Pre-Deployment Verification (Local)

- [x] `npx tsc --noEmit` exits `0`
- [x] `npx vitest run` passes all 60/60 tests (`novelStudio.test.ts` + `securityRemediation.test.ts`)
- [x] `npm run build` succeeds and generates `dist/_headers` + build-hashed `dist/sw.js` (`novel-agent-v4-<hash>`)
- [ ] Review `.env.example` and ensure zero API secrets or server `GEMINI_API_KEY` are added to Pages build env vars

## 2. Cloudflare Pages (Frontend PWA)

1. Build command: `npm run build`
2. Output directory: `dist`
3. Verify deployed headers (`dist/_headers` served by Cloudflare Pages):
   - `Content-Security-Policy` active with `frame-ancestors 'none'` and no dynamic script evaluation
   - `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`
   - `/sw.js` served with `Cache-Control: no-cache, no-store, must-revalidate`
4. Verify custom/production domain (e.g., `https://novel-agent.pages.dev`) matches the Worker CORS allowlist.

## 3. Cloudflare Worker (`novel-agent-mcp`)

1. Provision a real Cloudflare KV namespace (mandatory — Worker fails closed with `503 kv_not_configured` without it):
   ```bash
   npx wrangler kv namespace create MCP_KV
   ```
2. Update `wrangler.jsonc` (`kv_namespaces`) with the real generated namespace `id` (do not commit placeholder IDs).
3. Verify `[vars]` in `wrangler.jsonc`:
   - `FIREBASE_PROJECT_ID`: `"practical-premise-59v0l"` (or your Firebase Auth project ID)
   - `ALLOWED_ORIGINS`: comma-separated exact origin allowlist (e.g. `"https://novel-agent.pages.dev"`)
   - `ENABLE_REMOTE_WRITES`: keep `"false"` unless you intentionally want OAuth-approved remote BYOS chapter writes enabled
4. Ensure `ALLOW_IN_MEMORY_KV_FOR_TESTS` is **NOT** set in Cloudflare Worker environment variables or secrets.
5. Deploy Worker:
   ```bash
   npx wrangler deploy
   ```
6. **Post-Deploy Live Smoke Checks** (requires real deployed environment):
   - Confirm `GET https://<worker>/.well-known/oauth-protected-resource` returns valid JSON
   - Confirm `POST https://<worker>/oauth/authorize` without Firebase token returns `401`
   - Confirm `OPTIONS` from an untrusted `Origin` returns `403`
   - Confirm `npx wrangler kv key list` shows KV bindings active (zero `503 kv_not_configured` errors)
