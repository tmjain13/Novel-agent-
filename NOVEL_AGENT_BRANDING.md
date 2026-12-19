# Novel Agent Rebranding Inventory & Compatibility Notes

**Brand Name**: **Novel Agent** (formerly *AI Novel Studio*)

## 1. Visible Surface & Asset Changes

| Surface | File(s) | Updated Value / Identifier |
| :--- | :--- | :--- |
| Manifest & App Metadata | `metadata.json`, `public/manifest.json` | `"name": "Novel Agent"`, `"short_name": "Novel Agent"` |
| HTML Title & OpenGraph | `index.html` | `<title>Novel Agent — Creative Writing Studio</title>`, updated `og:title` & meta description |
| UI Headers, Modals & Exports | `src/components/LeftSidebar.tsx`, `src/components/NewProjectModal.tsx`, `src/components/ExportModal.tsx`, `src/components/modules/SettingsTab.tsx` | All visible app headers & export filename prefixes (`novel-agent-backup-*.json`) |
| Service Worker & Build Cache | `public/sw.js`, `vite.config.ts` | Build cache prefix `novel-agent-v4-<hash>`; cleans both `novel-agent-*` and legacy `ai-novel-studio-*` caches |
| Wrangler & Remote MCP Identity | `wrangler.jsonc`, `worker/mcpWorker.ts`, `src/services/mcp/mcpClient.ts`, `src/services/mcp/a2aAdapter.ts` | Worker `novel-agent-mcp`, MCP server `Novel Agent Remote MCP`, client `Novel Agent`, A2A `novel-agent-v1` / `Novel Agent Literary Agent` |
| HTTP Attribution & Diagnostics | `src/services/ai/providerRegistry.ts`, `src/utils/betaDiagnostics.ts`, `.env.example` | `X-Title: Novel Agent`, `appName: 'Novel Agent'` |
| Window Bridge Global | `src/services/mcp/localBridge.ts` | `window.novelAgentConnector` |

## 2. Intentionally Preserved Internal Identifiers (Zero Data-Loss Guarantee)

To avoid wiping existing users' local manuscripts, cloud Drive backups, or MCP preferences during upgrade, these internal identifiers are **intentionally preserved or kept as dual-read fallbacks**:

1. **IndexedDB Database Name (`src/db/storage.ts`)**: `ai_novel_studio_db` (v3) — kept untouched so every user's existing novels, chapters, characters, worldbuilding, canon facts, and revisions remain intact across upgrade.
2. **Google Drive BYOS Read Fallbacks (`src/services/storage/storageAdapter.ts`)**: Writes to `Novel Agent (BYOS)` / `novel-agent-project-<id>.json` (`format: 'novel-agent-byos-v1'`), while continuing to detect and read legacy `AI Novel Studio (BYOS)` folders, `ai-novel-project-<id>.json` files, and `ai-novel-studio-byos-v1` bundles.
3. **MCP Connector `localStorage` Keys (`localBridge.ts`, `mcpClient.ts`)**: Reads new `novel_agent_mcp_*` keys with seamless fallback migration from legacy `ai_novel_studio_mcp_*` keys.
4. **Cloudflare Service Worker Cleanup (`public/sw.js`)**: `activate` deletes stale caches matching both `novel-agent-*` and `ai-novel-studio-*`.
