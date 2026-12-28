# Novel Agent — Release Candidate 1 (`release/novel-agent-rc1`)

## Status Summary

- **Verdict:** **Local Release Candidate READY** / **Production Live Integration NOT YET VERIFIED**
- **Repository:** `tmjain13/Novel-agent-`
- **Branch:** `release/novel-agent-rc1` (branched cleanly from verified Milestone 6 commit `5553ab7f04cbc3bbf5014b07bc7c76b811e9b16f`)
- **Write Safety:** `ENABLE_REMOTE_WRITES=false` enforced across execution engine, UI, diagnostics, and host guides
- **Paid Infrastructure:** None added (local-first, RAM-only BYOK keys, zero background polling)

---

## Verified Commit Lineage & Discrepancy Resolution

Earlier Milestone 5 commit `aa45c71abd5a71271c1f19fd96b62a6dfc160c37` existed in a temporary workspace lost on container reset. Milestone 6 cleanly rehydrated from `origin/main` (`7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9`) by re-applying the exact preserved patches with verified SHA-256 checksums:

| Rehydrated Commit | Represents | Preserved Patch SHA-256 |
| --- | --- | --- |
| `7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9` | `origin/main` baseline | — |
| `1b4a5b2` | Combined Integration (`912b314`) | `ecda7700c988bf63898d5a28b436e7aa140409c9c93154cc16be54acf079d01b` |
| `7d2b335` | Milestone 4 (`bedbc29`) | `bc7192287d8376989b806acfa50646228b8b4a130cee0fa23d3f6fef67f57cd9` |
| `d94f128` | Milestone 5 (`aa45c71`) | `901620ec8084867e7e6314c2f9ab4f65bb7533ee9d5c368efa37d80f0f4498af` |
| `5553ab7` | Milestone 6 | `5413fdbea44ff2ea645d6b3a21db72ced440fa3b059c5805bbe87dfaf02e085e` |

SHA differences (`d94f128` vs `aa45c71`) are solely from Git commit metadata created during patch rehydration; patch bytes match identically.

---

## Included in Release Candidate 1 (Milestone 7 Polish)

1. **Accessibility & Touch Targets (`min-h-[48px]`):**
   - Upgraded primary navigation items, mobile drawer close button, hamburger menu button, header theme toggle, header `AI Keys` button, sidebar bottom CTAs, and `AI Hosts` URL input in `StandaloneAssistantShell.tsx` to `min-h-[48px]` (`min-w-[48px]` for icon buttons).
   - Upgraded all modal buttons in `OnboardingWizardModal.tsx` (`Skip Setup`, `Run Readiness Check`, action links, `Back`, `Next`, `Finish Setup`) to `min-h-[48px]`.
   - Kept `OnboardingWizardModal` lazy-loaded (no static cross-import defeating code splitting).
2. **Non-Blocking First-Run Experience:**
   - Added a compact, dismissible first-run banner at the top of the `Assistant` view when `novel_agent_onboarding_v1` is unset.
   - Users can launch the 4-step guided tour (**Start Setup Guide**) or dismiss permanently (**Skip Setup**) without blocking the primary `AI Execution Assistant` workspace.
3. **Final Documentation:**
   - `NOVEL_AGENT_USER_GUIDE.md` — non-technical Hindi/Hinglish + English guide covering all 12 core topics.
   - `RELEASE_CANDIDATE_NOTES.md` — this document.
4. **Release Candidate Regression Tests:**
   - `src/test/milestone7ReleaseCandidate.test.ts` — end-to-end local contract checks covering Context Guardian thresholds/redaction/Smart Handoff round-trip, `ENABLE_REMOTE_WRITES=false`, Consumer Gemini `Unsupported`, docs completeness, and zero hardcoded secrets.
   - Extended `tests/e2e/core-app.spec.ts` — verifies non-blocking banner dismissal persistence, >=48px primary touch targets, and zero horizontal overflow at `360px` mobile width.

---

## Protected Files Guarantee

Zero bytes changed versus `origin/main` (`7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9`) for all protected files:
- `worker/mcpWorker.ts`
- `wrangler.jsonc`
- `package.json`
- `bun.lock`

---

## Honest Verification Scope

### Tested Locally (RC1)
- TypeScript checks (Root, Companion, Worker + Functions)
- Full Vitest unit & integration suite (`src/test`)
- QA security tests (`npm run test:qa-security`)
- Dependency audit (`bun audit`)
- Production Vite bundle (`npm run build`)
- Playwright headless E2E & responsive/accessibility suites (`qa:quick`, `qa:mobile`, `qa:full`)

### NOT TESTED / BLOCKED (Requires External Environment)
- **Live ChatGPT / Claude / Gemini CLI / Cursor / VS Code OAuth + MCP handshakes** — requires deployed HTTPS staging origin + Worker/D1 binding.
- **Consumer Gemini direct MCP** — **Unsupported** by platform limitation.
- **Live GitHub / Cloudflare API calls with owner tokens** — intentionally not executed without owner credentials.
- **Physical Windows / macOS / Linux desktop companion launch with system Chromium** — NOT TESTED on physical desktop OSes.
- **Physical Android phone PWA installation & touch feel** — NOT TESTED on hardware (Android OS/companion caveat documented clearly).
- **Cloudflare Pages production deployment** — out of scope (no push, no merge, no deploy).

---

## Rollback Instructions

To return to Milestone 6 cleanly without affecting history:

```bash
git checkout feat/milestone-6-readiness-acceptance
```

To apply RC1 incrementally on top of Milestone 6 (`5553ab7`):

```bash
git apply --check release-novel-agent-rc1.patch
git apply release-novel-agent-rc1.patch
```
