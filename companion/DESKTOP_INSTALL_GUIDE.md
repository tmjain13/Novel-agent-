# Novel Agent — Local Companion Desktop Installation Guide

The **Local Execution Companion** is a **small, optional helper app** that runs on your own computer so Novel Agent can safely open and read websites in an isolated browser window.

> **Why no Electron / heavy installer?**
> The companion runs directly on lightweight **Node.js** and binds only to `127.0.0.1` (your own computer). That avoids shipping a 150 MB+ desktop shell, keeps memory use low, avoids auto-updaters or background daemons, and lets you inspect or delete everything in one folder.

---

## Before You Start
- **Android phones / tablets:** Android PWA **cannot** run the Node.js Local Companion or control the phone OS directly. Use the main Novel Agent PWA normally for Assistant chat, local files, Context Guardian, Diagnostics, and approved API connectors.
- **Desktop computers (Windows, macOS, Linux):** Install **Node.js 20 or newer** from [nodejs.org](https://nodejs.org/).

---

## 1. Windows Installation & Start
1. Download or copy the Novel Agent folder onto your PC (e.g., `Documents\NovelAgent`).
2. Open **Command Prompt** or **PowerShell** inside that folder and install the browser once:
   ```cmd
   npx playwright install chromium
   ```
3. Double-click **`companion\scripts\start-companion.bat`** (or run it in Command Prompt).
4. A black window will print two temporary codes:
   - **Challenge ID**
   - **Pairing Token** (single-use, expires in 2 minutes)
5. Open Novel Agent → **Connected Services** → **Advanced: Local Companion Pairing**.
6. Paste both codes, tick the confirmation box, and click **Confirm Pair**.
7. **To Stop:** Click the terminal window and press **`Ctrl + C`**, or click **Disconnect** inside Novel Agent.

---

## 2. macOS Installation & Start
1. Copy the Novel Agent folder to your Mac (e.g., `~/NovelAgent`).
2. Open **Terminal** in that folder and install the browser once:
   ```bash
   npx playwright install chromium
   ```
3. Run the launcher script:
   ```bash
   sh companion/scripts/start-companion.sh
   ```
   *(If macOS Gatekeeper asks about Terminal, this is standard local Node execution — no unsigned `.app` binary or kernel extension is installed.)*
4. Copy the printed **Challenge ID** and **Pairing Token** into Novel Agent → **Connected Services** → **Advanced: Local Companion Pairing**.
5. **To Stop:** Press **`Ctrl + C`** in Terminal.

---

## 3. Linux Installation & Start
1. Copy or clone the folder into `~/NovelAgent`.
2. Install Playwright Chromium once (and system deps if prompted):
   ```bash
   npx playwright install chromium
   ```
3. Start the companion:
   ```bash
   sh companion/scripts/start-companion.sh
   ```
4. Pair inside Novel Agent → **Connected Services** using the one-time Challenge ID and Pairing Token.
5. **To Stop:** Press **`Ctrl + C`** in the terminal.

---

## 4. Portable Execution
- You can keep the Novel Agent folder on a USB drive or secondary folder on any computer that has Node.js 20+.
- No Windows Registry keys, launchd agents, systemd services, or global background tasks are ever created.
- Optional environment variables before running the launcher:
  - `NOVEL_COMPANION_PORT=47821` (default loopback port)
  - `NOVEL_COMPANION_HEADLESS=false` (show the isolated browser window so you can sign in manually)
  - `NOVEL_COMPANION_ALLOW_LOCALHOST=true` (only for local development test pages on `127.0.0.1`)

---

## 5. Localhost Security Summary
- Listens strictly on **`127.0.0.1`** — never exposed to Wi-Fi, LAN, or the internet (`0.0.0.0` is blocked).
- Checks `Host` and `Origin` headers on every request (protects against DNS rebinding and malicious websites).
- Uses an **isolated browser context** (never touches your personal Chrome/Edge cookies, passwords, or history).
- Blocks arbitrary shell execution (`shell.exec`), unrestricted disk reads (`fs.read`), and `page.evaluate()`.
- Sensitive actions (clicks, form fills, downloads) always require single-use human approval.

---

## 6. Pairing Recovery (If Pairing Expires or Disconnects)
1. If more than **2 minutes** pass before pairing, the one-time token expires automatically.
2. Press **`Ctrl + C`** in the companion window.
3. Start the companion again — it generates a fresh Challenge ID and Pairing Token.
4. Click **Check Companion** in Novel Agent → **Connected Services**, then enter the new codes.
5. If a page shows a **login screen or CAPTCHA**, Novel Agent stops safely and does **not** bypass it. Restart with `NOVEL_COMPANION_HEADLESS=false` if you need to complete login manually yourself.

---

## 7. Update Strategy
1. Stop the running companion (`Ctrl + C`).
2. Replace the folder with the latest verified Novel Agent release (or `git pull` on your tracked branch).
3. Pairing sessions live in RAM only — simply start and re-pair after updating. No stored passwords or tokens exist on disk to migrate.

---

## 8. Clean Uninstall Procedure
1. Stop the companion (`Ctrl + C`).
2. Delete the Novel Agent folder.
3. *(Optional)* Remove Playwright's downloaded Chromium cache if no other app uses it:
   - **Windows:** `%USERPROFILE%\AppData\Local\ms-playwright`
   - **macOS:** `~/Library/Caches/ms-playwright`
   - **Linux:** `~/.cache/ms-playwright`
4. Clear temporary session data in your browser if desired. Nothing else is left behind on your system.
