# Google Drive BYOS Security & Sync — Novel Agent

**Implementations**: [`src/services/storage/googleDriveAuth.ts`](./src/services/storage/googleDriveAuth.ts), [`src/services/storage/storageAdapter.ts`](./src/services/storage/storageAdapter.ts), [`src/components/modules/SettingsTab.tsx`](./src/components/modules/SettingsTab.tsx)

## 1. Zero-Server Ownership & OAuth Scope

- **Scope**: Strictly `https://www.googleapis.com/auth/drive.file` (limits access strictly to files/folders created or opened by Novel Agent rather than the user's entire Google Drive).
- **Session-RAM-Only Token**: Google Drive OAuth access tokens (`sessionDriveAccessToken`) are held solely in browser RAM. Refreshing or closing the tab clears the token. Neither `localStorage`, `sessionStorage`, `IndexedDB`, nor `MCP_KV` persists Google Drive access tokens.
- **POST-Body Token Revocation**: Disconnecting sends `POST https://oauth2.googleapis.com/revoke` with `Content-Type: application/x-www-form-urlencoded` and the `token` inside the request body (`googleDriveAuth.ts:89`), never in the URL query string.

## 2. Folder, File Naming & Drive Query Injection Defense

- **Folder**: Looks up `Novel Agent (BYOS)` first and falls back to legacy `AI Novel Studio (BYOS)` so existing user Drive backups remain accessible without manual migration.
- **File Naming**: Uses `novel-agent-project-<projectId>.json` (falling back to `ai-novel-project-<projectId>.json` on read).
- **Query Literal Escaping**: `escapeDriveQueryLiteral()` (`storageAdapter.ts:134`) escapes backslashes (`\\`) and single quotes (`\'`) before constructing Drive `files.list` `q` filters (`L202–230`), neutralizing Drive search query injection.

## 3. Complete 12-Slice Bundle Parity & Conflict Protection

- **Format**: `novel-agent-byos-v1` (while accepting `ai-novel-studio-byos-v1` on pull).
- **Synced Project Slices (All 12)**:
  1. `novel`
  2. `storyBible`
  3. `chapters` (with `revisions`)
  4. `characters`
  5. `world`
  6. `timeline`
  7. `research`
  8. `canonFacts`
  9. `plotThreads`
  10. `styleProfile`
  11. `conversations`
  12. `projectFiles`
- **Conflict Guard (`BYOS_CONFLICT`)**: `pushProject` accepts `expectedRemoteUpdatedAt`. If Google Drive already holds a newer `updatedAt` snapshot, push aborts with `BYOS_CONFLICT: ...` (`storageAdapter.ts:263`). In **Settings -> Cloud Storage & Connectors**, users see the conflict notice and must explicitly pull remote changes or click **Force Overwrite**.
