# AI Novel Studio — Universal Connector Architecture

## 1. Executive Summary
The AI Novel Studio Universal Connector provides a stateless, high-performance bridge connecting external AI assistants (ChatGPT, Claude, Gemini, VS Code, Cursor) with local and cloud-backed novel projects.

## 2. Dual-Mode Operation
- **Mode A (Remote Connector):** Standard-compliant HTTP transport endpoint with OAuth 2.1 authentication for cloud AI clients.
- **Mode B (Local Connector):** Direct browser-local IndexedDB integration for local development tools.
