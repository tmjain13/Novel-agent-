# AI Novel Studio — Central AI Execution Gate Audit

**Audit Date:** 2026-12-18  
**Component:** Central AI Execution Gate (`generateWithProvider` in `src/services/ai/providerRegistry.ts` & `AIService.runTask`)  

---

## 1. Overview & Security Guarantee

The **Central AI Execution Gate** ensures that no AI generation task (whether AI chat, chapter writing assistance, story intelligence analysis, or model comparison) can execute unless the target provider has been explicitly configured with valid credentials and **successfully verified via a live test connection returning `Verified Working` (`connectionStatus === 'connected'`)**.

---

## 2. Gate Rules & Enforcement Logic

1. **Key Presence Check:** Verifies that a valid API key (or local endpoint for Ollama) is present in session memory.
2. **Connection Status Check (`getProviderConnectionStatus`):**
   - Evaluates whether the provider configuration status is explicitly `'connected'`.
   - Prevents execution if status is `'untested'`, `'Configured, Not Tested'`, or `'Requires Compatible Endpoint'`.
3. **Execution Block & Error Throwing:**
   - If unverified, throws: `Provider [Name] is not verified. Please run "Test Connection" in AI Connections and ensure it returns Verified Working before generating AI content.`
   - Logs the failed attempt securely via `UsageTracker` without leaking API keys.
4. **Session RAM Isolation:**
   - Keys live strictly in session memory and are never persisted to IndexedDB, localStorage, or export bundles.
   - Refreshing or clearing credentials instantly resets connection verification status.

---

## 3. Test Verification Coverage

- Zero AI execution with no API key.
- Zero AI execution with untested key (`connectionStatus = 'untested'`).
- Zero AI execution with failed connection or disconnected provider.
- Zero AI execution with unverified local Ollama endpoint.
- Successful execution only after `connectionStatus === 'connected'` via `testProviderConnection`.
