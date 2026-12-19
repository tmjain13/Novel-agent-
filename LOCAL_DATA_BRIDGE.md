# AI Novel Studio — Local-First Data Bridge

## 1. Architecture
Because user manuscripts reside securely in browser IndexedDB (`ai_novel_studio_db`), remote AI clients interact through the `LocalBridgeService` when the browser tab is active.

## 2. Privacy Guarantee
- Zero automatic uploads.
- Zero background synchronization.
- Data never leaves local storage unless explicitly queried during an active authenticated session.
