# Relay Hub

**Relay Hub** is a local-first **Phase 1 (Shared MCP Memory & Handoff Server)** + **Phase 2 (Unified Multi-Agent Command Center)** built for **Claude / Claude Code**, **ChatGPT / Codex**, and **Gemini / Antigravity**.

Zero external npm dependencies required — runs directly on **Node.js 24+** using built-in SQLite (`node:sqlite` + FTS5) and native `fetch`.

---

## Quick Start

### Option 1: Windows Desktop App Installer (`RelayHub-Setup.exe`)

Double-click **`dist\RelayHub-Setup.exe`** (also copied to `Downloads\RelayHub-Setup.exe`):

- Installs **Relay Hub** to `%LOCALAPPDATA%\RelayHub\RelayHub.exe` and registers it in Windows **Installed Apps** (with clean uninstaller).
- Creates **Start Menu** and **Desktop** shortcuts (`Relay Hub`) with the custom orbital icon—right-click either shortcut → **Pin to taskbar** to launch it anytime from your taskbar.
- Preserves your SQLite chats, memories, and API keys safely in `%LOCALAPPDATA%\RelayHub\data` across upgrades.
- Automatically runs `register-mcp` so Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, and Cursor stay connected to the same database.
- Includes the **Phase 4 Browser Extension** (`extension/`) for syncing & injecting handoffs with `chatgpt.com`, `claude.ai`, and `gemini.google.com`.

Rebuild both `dist\RelayHub.exe` and `dist\RelayHub-Setup.exe` anytime:

```powershell
cd c:\Users\kimgi\Documents\relay-hub
npm run build:exe
```

### Option 2: Run Directly in Terminal

```powershell
cd c:\Users\kimgi\Documents\relay-hub
npm start
```

Open **http://127.0.0.1:4318** in your browser.

---

## What You Can Do Right Away

1. **Zero-Terminal Onboarding ("Connect"):**
   - Click **Connect** in the bottom-left sidebar to install CLIs (`claude`, `codex`, `gemini`), launch OAuth sign-in, test API keys, and run **Sync All Apps** (auto-registers `relay-hub` MCP across Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, and Cursor).
2. **Command Any Agent, Model, Thinking Depth & Permission Mode:**
   - Pick **Claude**, **Codex**, **Gemini**, or **Auto**, choose from full native model lineups, set thinking depth (`Min` → `Max`), and toggle native permission/capability modes (`Default`, `Auto Edits`, `Plan`, `Bypass All`, `UltraCode`, `Git Worktree`, `Subagents`, `Code Review`, `Chrome`, `Sandbox`).
3. **Cross-Agent Workflows, Debate & Failover:**
   - Type **`/`** in the composer for built-in and custom playbooks (`/ship`, `/consensus`, `/debug`, `/second-opinion`), or click **Compare**, **Consensus**, or **Chain**.
   - Drop or paste (`Ctrl+V`) images and files straight into the composer—passed natively across Claude, Codex, and Gemini.
   - Click **Diff** on modified Git files or Compare worktrees to inspect color-coded diffs, revert, apply patches, or audit with another agent.
   - Hit a rate limit or error? Click **Failover →** to carry the full Handoff Packet straight to another agent without losing momentum, or click **Fork** on any turn to branch the thread.
4. **Global Spotlight Hotkey:**
   - Press **`Ctrl+Shift+Space`** from any Windows app to pop up a compact Relay Spotlight window.

---

## Scripts

- `npm start` — Start the unified web app & local orchestrator on `http://127.0.0.1:4318`
- `npm run mcp` — Start the stdio MCP server (used by Claude Code, Codex, Gemini CLI, and Antigravity)
- `npm run register:mcp` — Auto-register `relay-hub` MCP into Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, and Cursor
- `npm run build:exe` — Compile the standalone Windows desktop app (`dist/RelayHub.exe`)
- `npm run harvest` — Scan and index local Claude Code, Codex, and Antigravity transcripts
- `npm test` — Run the full automated test suite
