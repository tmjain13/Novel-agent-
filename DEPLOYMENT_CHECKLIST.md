# Deployment Checklist & Rollback Runbook — Novel Agent (Pages + Cloudflare Worker)

This runbook governs production deployment for:
1. **Frontend PWA**: Vite static bundle (`dist/`) -> Cloudflare Pages
2. **Remote MCP + OAuth 2.1 Worker**: `worker/mcpWorker.ts` -> Cloudflare Workers (`novel-agent-mcp`)

> **Important Pre-Deployment Gate**: Do **not** deploy until you confirm the exact Cloudflare account (`npx wrangler whoami`), create a real `MCP_KV` namespace ID, verify your actual Cloudflare Pages custom/production origin in `ALLOWED_ORIGINS`, and confirm `ENABLE_REMOTE_WRITES` remains `"false"`.

---

## 1. Pre-Deployment Verification (Local)

```bash
npx tsc --noEmit
npx vitest run
npm run build
bun audit
```

Confirm:
- `dist/_headers` exists and configures `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, and `/sw.js` `no-store`.
- `dist/sw.js` uses build-hashed cache `novel-agent-v4-<hash>`.
- Zero owner/shared AI keys exist in `.env*`, `metadata.json`, `wrangler.jsonc`, or `dist/`.

---

## 2. Environment Variable & Binding Inventory

### Frontend / Cloudflare Pages
- **Build Command**: `npm run build`
- **Output Directory**: `dist`
- **Secrets / Env Vars**: None required (`GEMINI_API_KEY` must **NOT** be added; users supply BYOK credentials in session RAM only). Optional `DISABLE_HMR="true"` for dev environments.
- **Public Firebase Web Config (`firebase-applet-config.json`)**: `projectId: "practical-premise-59v0l"`, `oAuthClientId` (used solely by user Google Sign-In + `drive.file` BYOS). Ensure authorized redirect/JavaScript origins in Firebase Console + Google Cloud Console include your actual Cloudflare Pages domain.

### Cloudflare Worker (`wrangler.jsonc` — `novel-agent-mcp`)
| Binding / Var | Value / Purpose | Secret? | Notes |
| :--- | :--- | :--- | :--- |
| `MCP_KV` | Real Cloudflare KV Namespace ID | Binding | **Mandatory.** Worker returns `503 kv_not_configured` if missing. |
| `FIREBASE_PROJECT_ID` | `"practical-premise-59v0l"` | Public Var | Pins RS256 JWK `iss` & `aud` verification. |
| `ALLOWED_ORIGIN` / `ALLOWED_ORIGINS` | `"https://novel-agent.pages.dev"` (or your verified domain) | Public Var | Strict CORS allowlist (comma-separated, no `*`). |
| `ENABLE_REMOTE_WRITES` | `"false"` | Public Var | Keep `"false"` by default; remote MCP runs read-only. |
| `ALLOWED_CLIENT_IDS` | Optional CSV | Public Var | Optional OAuth client ID allowlist. |
| `ALLOWED_REDIRECT_URIS` | Optional CSV | Public Var | Optional exact redirect URI allowlist. |
| `ALLOW_IN_MEMORY_KV_FOR_TESTS` | **DO NOT SET** | Forbidden in Prod | Test-only; also blocked on `.workers.dev` / `.pages.dev` hosts. |

---

## 3. Provisioning `MCP_KV` & Deploying the Worker

1. Authenticate and verify the target Cloudflare account:
   ```bash
   npx wrangler login
   npx wrangler whoami
   ```
2. Create the production `MCP_KV` namespace (never invent an ID):
   ```bash
   npx wrangler kv namespace create MCP_KV
   ```
3. Uncomment `kv_namespaces` in `wrangler.jsonc` and paste the **real** returned `id`.
4. Confirm `ALLOWED_ORIGINS` matches your verified Cloudflare Pages URL (if using a custom domain or different Pages project slug, update `wrangler.jsonc` before deploying).
5. Deploy Worker:
   ```bash
   npx wrangler deploy
   ```

---

## 4. Deploying Frontend to Cloudflare Pages

Via Cloudflare Pages Git integration (`tmjain13/Novel-agent-`, branch `main`, build `npm run build`, output `dist`) or Wrangler CLI:

```bash
npm run build
npx wrangler pages deploy dist --project-name novel-agent
```

---

## 5. Production Smoke-Test Script

Run immediately after deploying the Worker:

```bash
WORKER_URL="https://novel-agent-mcp.<your-subdomain>.workers.dev" \
ALLOWED_ORIGIN="https://novel-agent.pages.dev" \
node scripts/smoke-test-mcp.mjs
```

For full authenticated OAuth 2.1 + MCP + BYOS verification with a temporary test user token:

```bash
WORKER_URL="https://novel-agent-mcp.<your-subdomain>.workers.dev" \
ALLOWED_ORIGIN="https://novel-agent.pages.dev" \
FIREBASE_ID_TOKEN="<user-firebase-id-token>" \
AUTHORIZED_PROJECTS="<project-id>" \
DRIVE_ACCESS_TOKEN="<ephemeral-drive-token>" \
node scripts/smoke-test-mcp.mjs
```

---

## 6. Rollback Instructions

- **Worker Rollback**:
  ```bash
  npx wrangler deployments list
  npx wrangler rollback <previous-version-id>
  ```
  If an OAuth secret/session incident occurs, flush active OAuth sessions by deleting keys or swapping to a newly created `MCP_KV` namespace and re-deploying.
- **Pages Rollback**:
  - In Cloudflare Dashboard -> **Workers & Pages** -> **novel-agent** -> **Deployments**, click **Rollback to this deployment** on the last healthy build (or re-deploy the prior verified commit from `main`).
  - Client Service Workers automatically drop old `novel-agent-*` / `ai-novel-studio-*` caches on `activate` (`public/sw.js` served with `no-store`).
