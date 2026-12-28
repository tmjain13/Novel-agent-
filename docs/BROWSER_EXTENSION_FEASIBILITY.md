# Browser Extension Feasibility Assessment (Context Guardian Phase 5)

Status: **Investigated — Extension Not Built Yet**  
PWA Dependency: **Zero** (Novel Agent PWA runs 100% independently without an extension).

## 1. What Can Be Measured Reliably
- **Visible conversation DOM text** rendered inside the active user-opened tab (`chatgpt.com`, `claude.ai`, `gemini.google.com`) when the user explicitly clicks the extension action.
- **Estimated local token count** computed from rendered text (~3.8 chars/token hybrid), strictly tagged **`Estimated`**.
- **Active host origin** to match default model context capacities cleanly.
- **1-click sanitized handoff capture** (copy-ready or manual import into Context Guardian).

## 2. What Cannot Be Accessed (And Must Never Be Claimed)
- **Hidden system prompts, custom instructions, or hidden developer prompts**.
- **Server-side MCP tool schemas & hidden tool-invocation tokens**.
- **Silent context compaction / eviction** performed server-side by ChatGPT, Claude, or Gemini web interfaces.
- **Private internal web APIs or session cookies** (bypassing platform security or scraping undocumented endpoints is strictly forbidden).

## 3. Minimum Browser Permissions (MV3)
- **Allowed (Least Privilege):** `activeTab` (user-gesture invoked), `scripting` (runs only after click), opt-in `optional_host_permissions` scoped strictly to explicit AI host origins.
- **Forbidden:** `<all_urls>`, `cookies`, `webRequest`, background DOM scraping, automatic network upload.

## 4. Privacy Implications
- Chat threads may include secrets, credentials, or private code.
- All token counting and secret scrubbing (`AIza...`, `sk-...`, `ghp_...`, `Bearer ...`) MUST execute locally in memory with **zero** automatic cloud upload.

## 5. Compatibility Limitations
- Host DOM structures change frequently across frontend deployments.
- Mobile browsers (Chrome on Android, Safari on iOS) lack consistent desktop MV3 extension support.
- Therefore, **Context Guardian inside the PWA** treats browser chat hosts with `"Unknown"` when no transcript or host usage snapshot is provided, and `"Estimated"` when the user pastes an excerpt — guaranteeing honest accuracy on every device.
