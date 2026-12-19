# AI Novel Studio — Connector Architecture

## 1. Overview
The AI Novel Studio Universal Connector establishes a secure, lightweight Model Context Protocol (MCP) bridge between authorized external AI assistants (such as ChatGPT with MCP client support) and the local-first browser IndexedDB storage.

## 2. Core Principles
- **Local-First Authority:** The browser remains the absolute authority for project data. No permanent cloud storage of manuscripts is required or used.
- **Explicit Authorization:** Users must enable the connector and authorize sessions with explicit scopes (read-only vs read/write).
- **Zero Recurring Cost:** Operates entirely within free browser capabilities and static client-side execution, eliminating the need for paid server infrastructure or vector databases.
