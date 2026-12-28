# Novel Agent — User Guide (Hindi/Hinglish + English)

**Release Candidate:** `release/novel-agent-rc1` (Local Release Candidate — based on Milestone 6 `5553ab7`)  
**Repository:** `tmjain13/Novel-agent-`  
**Safe Default:** `ENABLE_REMOTE_WRITES=false` (remote writes disabled by default)

This guide is written for non-technical users in simple **Hindi/Hinglish + English**. It explains honestly what works offline right now, what needs external configuration, and what is unsupported.

---

## 1. Novel Agent Kya Karta Hai? (What Novel Agent Does)

- **English:** Novel Agent is a **universal AI execution, permissions, verification, and recovery layer**. External AI hosts (like ChatGPT, Claude, Gemini CLI, Cursor, or VS Code) handle reasoning, while Novel Agent checks permissions, runs only approved tasks, verifies outputs, tracks context limits, and protects your secrets in RAM.
- **Hinglish:** Novel Agent koi naya chatbot nahi hai. Yeh ek **secure execution layer** hai. Sochne (reasoning) ka kaam aapka AI host karta hai; Novel Agent permissions check karta hai, approval maangta hai, result verify karta hai, aur aapki API keys ko sirf temporary RAM mein rakhta hai.
- **Legacy Novel Studio:** Purana Novel Studio safe aur alag se preserved hai. Sidebar ke bottom mein **"Open Legacy Novel Studio"** button se aap kabhi bhi use khol sakte hain.

---

## 2. Start Kaise Karein? (How to Start)

1. App kholte hi aapko **Standalone AI Assistant** dikhega (7 workspaces: `Assistant`, `Executions`, `Connected Services`, `AI Hosts`, `Diagnostics`, `Permissions`, `Context Guardian`).
2. Pehli baar aane par upar ek **non-blocking First-Run Setup banner** dikhega:
   - **"Start Setup Guide"** click karke 4-step local setup tour dekhein.
   - Ya **"Skip Setup"** click karke seedha Assistant use karein (`localStorage` key `novel_agent_onboarding_v1` mein sirf dismissal status save hota hai, koi secret nahi).
3. **Diagnostics** tab mein jakar **"Run Read-Only Acceptance Test"** dabayein taaki aapko honest local readiness status mile (no fake `Connected` or `Tested` badges).

---

## 3. ChatGPT aur Claude Connection (Connecting ChatGPT & Claude)

- **Direct MCP Support:** ChatGPT (MCP-enabled plans/clients) aur Claude (MCP-compatible clients) dono ke liye Novel Agent HTTPS MCP endpoint (`/v2/mcp`) + OAuth 2.0 discovery support karta hai.
- **Setup Steps:**
  1. `AI Hosts` tab kholein aur **ChatGPT** ya **Claude** select karein.
  2. Agar aapka staging/production HTTPS Worker deployed hai, toh uska `https://...` origin enter karein.
  3. Built-in **Setup Guide** aur **MCP Config Snippet** copy karein (snippets mein koi secret key nahi hoti).
  4. **Verification Steps** follow karke confirmation karein.
- **Honest Status:** Jab tak aap apna real HTTPS staging origin deploy karke OAuth login verify nahi karte, host stage **`Registered`** ya **`Configured`** dikhega — **`Connected` / `Tested` fake nahi kiya jayega**.

---

## 4. Gemini CLI, Cursor, VS Code aur Consumer Gemini (Other Hosts & Limitations)

- **Supported (MCP-Capable):** `ChatGPT`, `Claude`, `Gemini CLI`, `Cursor`, `VS Code`, aur anya MCP-compatible hosts.
- **STRICT LIMITATION — Consumer Gemini (`gemini.google.com`):** **Unsupported**. Consumer Gemini web app arbitrary custom MCP servers se directly connect nahi ho sakta.
  - **Workaround:** `Assistant` tab mein Novel Agent ek **zero-cost manual execution brief** prepare karta hai jise aap copy-paste karke Consumer Gemini ya kisi bhi web chat mein use kar sakte hain.
- **Important:** `Gemini CLI` (developer CLI tool) aur `Consumer Gemini` (normal web chat) alag-alag cheezein hain.

---

## 5. GitHub, Cloudflare, Local Files & OpenAPI Connectors

| Connector | Default State | How It Works |
| --- | --- | --- |
| **Local Files** | **Available (Offline Ready)** | User ke explicit selection ke baad browser RAM mein read-only access. Arbitrary disk scan nahi hota. |
| **GitHub** | **Not Configured** | Optional RAM-only token (`ghp_...` / fine-grained PAT) se read-only repo inspection. Public repo check token ke bina bhi ho sakta hai. |
| **Cloudflare** | **Not Configured** | Optional RAM-only read-only token se safe status inspection. **`ENABLE_REMOTE_WRITES=false`** hamesha enforced rehta hai — koi deploy/delete/DNS write nahi hota. |
| **OpenAPI** | **Not Configured** | Custom OpenAPI schema registration & safe validation (read-only by default). |
| **Browser (via Companion)** | **Unavailable (unless Companion runs)** | Optional Local Companion chalne par hi isolated Playwright browser session active hota hai. |

**Security Rule:** Tokens sirf temporary RAM mein rehte hain. Page refresh ya tab close karne par tokens clear ho jate hain — kabhi `localStorage`, `sessionStorage`, ya `IndexedDB` mein save nahi hote.

---

## 6. Browser Automation (Isolated & Safe)

- Browser tasks sirf **optional Local Companion (`127.0.0.1`)** ke through chal sakte hain.
- Supported safe read operations: navigation within approved boundaries, **`page.find_text`**, **`page.metadata`**, passive screenshot/evidence capture (path-contained).
- **Passive Login / CAPTCHA Detection:** Agar page par login prompt ya CAPTCHA mile, toh Novel Agent ruk kar user ko batata hai. Yeh kabhi login ya CAPTCHA bypass nahi karta.
- **Approval Required:** Clicks, form submits, downloads, ya koi bhi sensitive action single-use human approval ke bina execute nahi hota.

---

## 7. Local Companion Setup (Windows / macOS / Linux + Android Caveat)

- **No Electron Bloat:** Companion lightweight loopback HTTP server (`127.0.0.1:47821`) hai, secured by:
  - Loopback-only binding (`127.0.0.1`)
  - HMAC pairing signature
  - Timestamp + nonce replay protection
  - Origin & Host header validation
  - Path containment on evidence files
  - Automatic approval clear on disconnect
- **How to Start (Manual Only):**
  - **macOS / Linux:** `companion/scripts/start-companion.sh`
  - **Windows:** `companion/scripts/start-companion.bat`
  - Detailed steps, pairing recovery, aur uninstall instructions: `companion/DESKTOP_INSTALL_GUIDE.md`.
- **Android PWA Caveat (Important!):** Android phone par PWA desktop companion run nahi kar sakta aur phone OS ya doosri apps ko directly control nahi kar sakta. **Core PWA features (Assistant, Context Guardian, Smart Handoff, Local Files, Diagnostics, Legacy Novel Studio) Android par bina companion ke smoothly kaam karte hain.**

---

## 8. Permissions & Human Approvals

- Har sensitive task `Permissions` aur `Assistant` Approval Gate se guzarta hai.
- **Single-Use Approval:** Ek approval sirf ek action ke liye valid hai — reuse nahi ho sakta.
- **Remote Writes Locked:** `ENABLE_REMOTE_WRITES=false` hardcoded policy hai, isliye GitHub push/merge, Cloudflare deploy, ya remote mutation blocked rehte hain.
- **Audit Log & Redaction:** Execution reports aur audit entries automatically secrets/tokens redact karke store hoti hain.

---

## 9. Context Guardian (Token Limits & Warnings)

Context Guardian aapke AI chat context window ko track karta hai taaki chat achanak limit hit karke context na khoye.

- **Honest Source Labels:**
  - **`Host-Reported`:** Jab AI host ya API exact token usage return kare.
  - **`Estimated`:** Local heuristic estimate (pasted transcript ya message history se).
  - **`Unknown`:** Jab koi data available na ho. *(Consumer ChatGPT ke liye kabhi fake "exact" count show nahi hota.)*
- **Thresholds:**
  - **`70%` — Advisory:** Context bhar raha hai; summary banane par vichar karein.
  - **`85%` — Warning:** Smart Handoff build karne ka sahi samay.
  - **`95%` — Critical:** Immediate handoff recommended to avoid truncation.
- **Secret Redaction:** Transcripts aur summaries se token/key patterns automatically redact kiye jate hain.

---

## 10. Smart Handoff Export & Restore

Jab ek AI chat lambi ho jaye ya aap ek host se doosre host (e.g., ChatGPT -> Claude) par shift karna chahein:

1. `Context Guardian` tab kholein.
2. **"Build Smart Handoff"** click karein — ek clean, portable, secret-redacted `# SMART HANDOFF` package generate hoga.
3. Ise copy ya export karke nayi chat ya doosre device mein paste karein.
4. Restore karne ke liye **"Restore From Handoff"** box mein paste karein aur **"Restore Handoff Package"** dabayein.

---

## 11. Offline Kya-Kya Kaam Karta Hai? (What Works Offline)

Bin kisi server, cloud database, ya paid API key ke yeh features **100% offline/local** kaam karte hain:

- Standalone AI Assistant UI & manual execution brief generator
- First-Run Setup Guide & Diagnostics UI (zero background polling)
- Context Guardian (transcript estimation, 70/85/95% alerts, redaction, Smart Handoff build/restore)
- Execution Engine local read-only tasks, capability matrix, recovery scan, approval gate
- Local Files connector (user-selected RAM files)
- Legacy Novel Studio (IndexedDB persistence, chapters, JSON backup export/import)
- Light/Dark theme persistence & responsive mobile layout (360px+)

---

## 12. External Configuration Kya Maangta Hai? (What Requires External Setup)

Live use ke liye neeche di gayi cheezein user ko khud configure karni hoti hain:

- **Live External AI Calls (BYOK):** Apni API key `AI Keys` modal mein daalein (RAM-only; no shared keys).
- **Live MCP Connections (ChatGPT / Claude / Gemini CLI / Cursor / VS Code):** Deployed HTTPS Cloudflare Pages + Worker + OAuth/D1 setup zaroori hai.
- **Live GitHub / Cloudflare Inspection:** Optional RAM-only read-only PAT/token aur internet connection.
- **Browser Automation:** Desktop/laptop par manual Local Companion launch + pairing + Chromium availability.

---

## Failure Recovery Summary (No Auto-Retry)

Kisi bhi connection failure, expired pairing, ya CAPTCHA ke case mein Novel Agent **automatically retry nahi karta**. Seedha `Diagnostics -> Failure Recovery` tab kholein — wahan 8 safe step-by-step recovery playbooks milenge.
