# Novel Agent — Optional Local Execution Companion

The **Local Execution Companion** is an optional, user-launched Node.js companion process that lets Novel Agent execute authorized browser workflows through Playwright inside isolated browser contexts.

> **Important**: The Novel Agent PWA cannot install, spawn, or manage native processes on its own. Starting this companion is always an explicit user action. The PWA continues to work completely normally without it.

## Security Model
- Binds strictly to **`127.0.0.1` loopback only** (refuses `0.0.0.0` or public addresses).
- Validates `Host` and `Origin` headers on every request (no wildcard CORS).
- Uses a short-lived, cryptographically random, **single-use pairing token** plus explicit user confirmation in the PWA.
- Authenticates every command with **HMAC-SHA256**, timestamp skew validation (±30s), and nonce replay protection.
- Uses **isolated Playwright contexts** (no personal Chrome profile, cookies, history, or saved passwords).
- Blocks private IPs, metadata endpoints, `file:`, `javascript:`, `data:` navigations, unapproved redirects, popups, and arbitrary `page.evaluate()` / shell commands.
- Requires single-use human approval bindings from the PWA's Phase 3 `ApprovalService` for clicks, fills, selects, checks, unchecks, and downloads.

## Manual Setup & Startup
Requirements: Node.js 20+ (v22 tested) and existing repository dependencies (`playwright` / `@playwright/test` and `tsx`).

```bash
# Install Chromium browser once (explicit user command; never runs silently)
npx playwright install chromium

# Start the companion manually (loopback only on 127.0.0.1:47821)
npx tsx companion/src/index.ts
```

Optional environment flags:
- `NOVEL_COMPANION_PORT=47821` — change loopback port
- `NOVEL_COMPANION_HEADLESS=false` — show the controlled browser window (useful for manual sign-in)
- `NOVEL_COMPANION_ALLOW_LOCALHOST=true` — allow explicit local-development test sites on `127.0.0.1` / `localhost`

After startup, copy the printed **Challenge ID** and **one-time Pairing Token** into **Novel Agent → Connected Services → Local Execution Companion** and click **Confirm Pair**.

## Platform Compatibility
- **Windows / macOS / Linux (Desktop):** Supported via Node.js 20+ and Playwright Chromium launched manually by the user on `127.0.0.1`.
- **Android PWA:** Cannot run a local Node.js companion or control the phone OS directly. The PWA remains fully functional for Assistant chat, local files, Context Guardian, and approved cloud/API connectors without the companion.
